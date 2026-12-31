"""Validate causal Qlib expressions. Calculation is delegated to Qlib operators."""

import ast
import re

from raqs.contracts import Refusal

FIELDS = {"open", "high", "low", "close", "volume", "factor"}
WINDOW_POSITIONS = {
    name: 1
    for name in (
        "Ref",
        "Mean",
        "Std",
        "Var",
        "Sum",
        "Max",
        "Min",
        "Med",
        "Mad",
        "Rank",
        "Delta",
        "EMA",
        "WMA",
        "Slope",
        "Rsquare",
        "Resi",
        "Count",
        "IdxMax",
        "IdxMin",
        "Quantile",
    )
}
WINDOW_POSITIONS.update(Corr=2, Cov=2)
WINDOWED = set(WINDOW_POSITIONS)
FUNCTIONS = WINDOWED | {"Abs", "Log", "Sign", "Greater", "Less", "If", "Power"}
ARITY = {name: position + 1 for name, position in WINDOW_POSITIONS.items()}
ARITY.update(Abs=1, Log=1, Sign=1, Greater=2, Less=2, Power=2, If=3, Quantile=3)


def referenced_fields(expression):
    declared = set(re.findall(r"\$([A-Za-z_][A-Za-z_0-9]*)", expression))
    bare = set(re.findall(r"(?<![\w$])([A-Za-z_][A-Za-z_0-9]*)\b(?!\s*\()", expression))
    fields = declared | (bare - FUNCTIONS)
    if any(name.startswith("_") for name in fields):
        raise Refusal("expression_field", "Data fields must be public identifiers")
    return fields | FIELDS


def compile_expression(expression: str, fields=FIELDS) -> str:
    names = "|".join(sorted(fields))
    result = re.sub(rf"(?<![\w$])({names})\b(?!\s*\()", r"$\1", expression)
    if not re.search(r"\$[A-Za-z_]", result):
        result = f"($close*0)+({result})"
    replaced = re.sub(r"\$([A-Za-z_][A-Za-z_0-9]*)", r"field_\1", result)
    try:
        tree = ast.parse(replaced, mode="eval")
    except SyntaxError as error:
        raise Refusal("expression_syntax", str(error)) from error

    class NativeUnary(ast.NodeTransformer):
        changed = False

        def visit_UnaryOp(self, node):
            node = self.generic_visit(node)
            if isinstance(node.operand, ast.Constant):
                return node  # Preserve scalar literals and reject signed windows as before.
            if isinstance(node.op, ast.USub):
                self.changed = True
                return ast.copy_location(
                    ast.BinOp(left=ast.Constant(0), op=ast.Sub(), right=node.operand), node
                )
            if isinstance(node.op, ast.UAdd):
                self.changed = True
                return node.operand
            return node

    adapter = NativeUnary()
    tree = adapter.visit(tree)
    if adapter.changed:
        result = re.sub(
            r"\bfield_([A-Za-z_][A-Za-z_0-9]*)\b", r"$\1", ast.unparse(ast.fix_missing_locations(tree))
        )
    return result


def validate(expression: str, fields=FIELDS) -> None:
    if len(expression) > 1200:
        raise Refusal("expression_complexity", "Expression exceeds the supported size")
    replaced = re.sub(r"\$([A-Za-z_][A-Za-z_0-9]*)", r"field_\1", compile_expression(expression, fields))
    try:
        tree = ast.parse(replaced, mode="eval")
    except SyntaxError as error:
        raise Refusal("expression_syntax", str(error)) from error
    nodes = list(ast.walk(tree))
    if len(nodes) > 160:
        raise Refusal("expression_complexity", "Too many expression nodes")
    allowed = (
        ast.Expression,
        ast.BinOp,
        ast.UnaryOp,
        ast.Call,
        ast.Name,
        ast.Load,
        ast.Constant,
        ast.Add,
        ast.Sub,
        ast.Mult,
        ast.Div,
        ast.Pow,
        ast.USub,
        ast.UAdd,
        ast.Compare,
        ast.Gt,
        ast.GtE,
        ast.Lt,
        ast.LtE,
        ast.Eq,
        ast.NotEq,
        ast.BitAnd,
        ast.BitOr,
    )
    for node in nodes:
        if not isinstance(node, allowed):
            raise Refusal("expression_operator", type(node).__name__)
        if isinstance(node, ast.Compare) and len(node.ops) != 1:
            raise Refusal(
                "expression_operator",
                "Combine separate comparisons with & or |; chained Python truth tests are unsupported",
            )
        if (
            isinstance(node, ast.Name)
            and node.id not in FUNCTIONS
            and node.id not in {f"field_{f}" for f in fields}
        ):
            raise Refusal("expression_field", node.id)
        if isinstance(node, ast.Constant) and (type(node.value) not in {int, float} or abs(node.value) > 1e9):
            raise Refusal("expression_literal", "Only bounded numeric literals are supported")
        if isinstance(node, ast.Call):
            if not isinstance(node.func, ast.Name) or node.func.id not in FUNCTIONS or node.keywords:
                raise Refusal("expression_function", "Unknown function or keyword arguments")
            if len(node.args) != ARITY[node.func.id]:
                raise Refusal(
                    "expression_arguments", f"{node.func.id} expects {ARITY[node.func.id]} arguments"
                )
            if node.func.id in WINDOWED:
                position = WINDOW_POSITIONS[node.func.id]
                if (
                    len(node.args) <= position
                    or not isinstance(node.args[position], ast.Constant)
                    or type(node.args[position].value)
                    not in ({int, float} if node.func.id == "EMA" else {int})
                ):
                    raise Refusal("expression_window", "Windows must be fixed causal integers")
                n = node.args[position].value
                if not 0 <= n <= 2520 or (type(n) is float and not 0 < n < 1):
                    raise Refusal("expression_future", "Future references and invalid windows are prohibited")
                if node.func.id == "Quantile" and (
                    not isinstance(node.args[2], ast.Constant)
                    or type(node.args[2].value) not in {int, float}
                    or not 0 <= node.args[2].value <= 1
                ):
                    raise Refusal("expression_quantile", "Use a fixed quantile between zero and one")


def canonical_expression(expression: str, fields=FIELDS) -> str:
    """Normalize a causal Qlib expression to a deterministic canonical form for candidate deduplication.

    Canonicalizes field `$` prefixes, whitespace, redundant parentheses, exact integer floats (`1.0` -> `1`),
    `a + (-b)` / `0 - x` forms, and commutative/associative operand ordering (`+`, `*`, `&`, `|`, `==`, `!=`).
    """
    compiled = compile_expression(expression, fields)
    replaced = re.sub(r"\$([A-Za-z_][A-Za-z_0-9]*)", r"field_\1", compiled)
    tree = ast.parse(replaced, mode="eval")

    def _norm_num(val):
        if isinstance(val, float) and val.is_integer():
            return int(val)
        return val

    def _flatten_add(node: ast.AST) -> list[tuple[int, ast.AST]]:
        """Decompose additive trees into signed terms `(+1/-1, expr)` so `a - 1` and `-1 + a` match."""
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
            return _flatten_add(node.left) + _flatten_add(node.right)
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Sub):
            if isinstance(node.left, ast.Constant) and node.left.value == 0:
                return [(-sign, term) for sign, term in _flatten_add(node.right)]
            return _flatten_add(node.left) + [(-sign, term) for sign, term in _flatten_add(node.right)]
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
            return [(-sign, term) for sign, term in _flatten_add(node.operand)]
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.UAdd):
            return _flatten_add(node.operand)
        if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)) and node.value < 0:
            return [(-1, ast.Constant(value=_norm_num(-node.value)))]
        return [(1, node)]

    def _flatten_mul(node: ast.AST) -> list[ast.AST]:
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Mult):
            return _flatten_mul(node.left) + _flatten_mul(node.right)
        return [node]

    def _flatten_bit(node: ast.AST, op_type) -> list[ast.AST]:
        if isinstance(node, ast.BinOp) and isinstance(node.op, op_type):
            return _flatten_bit(node.left, op_type) + _flatten_bit(node.right, op_type)
        return [node]

    def _canonical_str(node: ast.AST) -> str:
        if isinstance(node, ast.Expression):
            return _canonical_str(node.body)
        if isinstance(node, ast.Constant):
            val = _norm_num(node.value)
            return repr(val)
        if isinstance(node, ast.Name):
            return "$" + node.id[6:] if node.id.startswith("field_") else node.id
        if isinstance(node, ast.UnaryOp):
            if isinstance(node.op, ast.UAdd):
                return _canonical_str(node.operand)
            if isinstance(node.op, ast.USub):
                return f"(-{_canonical_str(node.operand)})"
        if isinstance(node, ast.Call):
            fn = node.func.id if isinstance(node.func, ast.Name) else ast.unparse(node.func)
            args = ",".join(_canonical_str(arg) for arg in node.args)
            return f"{fn}({args})"
        if isinstance(node, ast.BinOp):
            if isinstance(node.op, (ast.Add, ast.Sub)):
                terms = _flatten_add(node)
                rendered = sorted(
                    ((sign, _canonical_str(term)) for sign, term in terms),
                    key=lambda item: (item[1], -item[0]),
                )
                parts = []
                for idx, (sign, text) in enumerate(rendered):
                    if idx == 0:
                        parts.append(text if sign > 0 else f"-{text}")
                    else:
                        parts.append(f"+{text}" if sign > 0 else f"-{text}")
                return "(" + "".join(parts) + ")"
            if isinstance(node.op, ast.Mult):
                factors = sorted(_canonical_str(item) for item in _flatten_mul(node))
                return "(" + "*".join(factors) + ")"
            if isinstance(node.op, (ast.BitAnd, ast.BitOr)):
                op_sym = "&" if isinstance(node.op, ast.BitAnd) else "|"
                parts = sorted(_canonical_str(item) for item in _flatten_bit(node, type(node.op)))
                return "(" + op_sym.join(parts) + ")"
            op_map = {ast.Div: "/", ast.Pow: "**"}
            sym = op_map.get(type(node.op), "?")
            return f"({_canonical_str(node.left)}{sym}{_canonical_str(node.right)})"
        if isinstance(node, ast.Compare) and len(node.ops) == 1 and len(node.comparators) == 1:
            op = node.ops[0]
            lhs, rhs = _canonical_str(node.left), _canonical_str(node.comparators[0])
            if isinstance(op, (ast.Eq, ast.NotEq)):
                a, b = sorted((lhs, rhs))
                sym = "==" if isinstance(op, ast.Eq) else "!="
                return f"({a}{sym}{b})"
            sym_map = {ast.Gt: ">", ast.GtE: ">=", ast.Lt: "<", ast.LtE: "<="}
            return f"({lhs}{sym_map.get(type(op), '?')}{rhs})"
        return re.sub(r"\bfield_([A-Za-z_][A-Za-z_0-9]*)\b", r"$\1", ast.unparse(node))

    return _canonical_str(tree)


def expression_tokens(expression: str, fields=FIELDS) -> dict[str, int]:
    """Extract normalized structural AST tokens (fields, operator+window pairs, binary ops) for similarity search."""
    compiled = compile_expression(expression, fields)
    replaced = re.sub(r"\$([A-Za-z_][A-Za-z_0-9]*)", r"field_\1", compiled)
    tree = ast.parse(replaced, mode="eval")
    counts: dict[str, int] = {}

    def _inc(token: str) -> None:
        counts[token] = counts.get(token, 0) + 1

    for node in ast.walk(tree):
        if isinstance(node, ast.Name):
            if node.id.startswith("field_"):
                _inc(f"field:${node.id[6:]}")
        elif isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
            fn = node.func.id
            _inc(f"fn:{fn}")
            pos = WINDOW_POSITIONS.get(fn)
            if pos is not None and len(node.args) > pos and isinstance(node.args[pos], ast.Constant):
                win = node.args[pos].value
                if isinstance(win, float) and win.is_integer():
                    win = int(win)
                _inc(f"fn_win:{fn}:{win}")
                if isinstance(win, (int, float)):
                    bucket = "short" if win <= 10 else ("medium" if win <= 30 else "long")
                    _inc(f"fn_bucket:{fn}:{bucket}")
        elif isinstance(node, ast.BinOp):
            _inc(f"op:{type(node.op).__name__}")
        elif isinstance(node, ast.Compare) and node.ops:
            _inc(f"cmp:{type(node.ops[0]).__name__}")
    return counts

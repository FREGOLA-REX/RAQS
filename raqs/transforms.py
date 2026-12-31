"""Training-only feature transforms using sklearn and stable linear algebra."""

from __future__ import annotations

import numpy as np
import pandas as pd
from scipy.linalg import lstsq, qr
from sklearn.decomposition import PCA
from sklearn.preprocessing import StandardScaler

from raqs.contracts import Refusal


class Orthogonalizer:
    def __init__(self, drop_degenerate):
        self.drop_degenerate = drop_degenerate

    def fit(self, x):
        retained, columns = [], []
        for index in range(x.shape[1]):
            vector = np.eye(x.shape[1])[:, index]
            if retained:
                coefficients = lstsq(x[:, retained], x[:, index])[0]
                vector[retained] -= coefficients
            residual = x @ vector
            tolerance = np.finfo(float).eps * max(x.shape) * max(1, np.linalg.norm(x[:, index])) * 100
            if np.linalg.norm(residual) <= tolerance:
                if not self.drop_degenerate:
                    raise Refusal("transform_rank", "Sequential orthogonalization found a redundant feature")
                continue
            retained.append(index)
            columns.append(vector)
        if not retained:
            raise Refusal("transform_rank", "No nondegenerate orthogonal feature remains")
        self.retained = retained
        self.matrix = np.column_stack(columns)
        return self

    def transform(self, x):
        return x @ self.matrix


class SymmetricWhitening:
    def __init__(self, specification):
        self.specification = specification

    def fit(self, x):
        rank = int(np.linalg.matrix_rank(x))
        if rank < x.shape[1] and not self.specification.drop_degenerate:
            raise Refusal(
                "transform_rank", "ZCA input is rank-deficient; explicitly allow removal of redundant inputs"
            )
        _, _, pivots = qr(x, mode="economic", pivoting=True)
        self.retained = sorted(pivots[:rank].tolist())
        selected = x[:, self.retained]
        covariance = selected.T @ selected / (len(selected) - 1)
        eigenvalues, eigenvectors = np.linalg.eigh(covariance)
        floor = max(
            self.specification.regularization * float(np.trace(covariance)) / rank,
            np.finfo(float).eps * max(1, float(eigenvalues.max())),
        )
        self.matrix = (eigenvectors * (1 / np.sqrt(np.maximum(eigenvalues, floor)))) @ eigenvectors.T
        self.floor = floor
        self.eigenvalues = eigenvalues
        return self

    def transform(self, x):
        return x[:, self.retained] @ self.matrix


def _days(index):
    """Each day's positions in a (instrument, datetime) index, in date order, with the day's key and codes."""
    from raqs.clock import key

    stamps = index.get_level_values("datetime")
    codes = index.get_level_values("instrument")
    for stamp in sorted(set(stamps)):
        positions = np.flatnonzero(stamps == stamp)
        yield key(stamp), [str(codes[i]) for i in positions], positions


def kept_state(state):
    """A fitted custom state as a run's receipt keeps it: whole when small, otherwise its digest and size."""
    import hashlib
    import json

    text = json.dumps(state, sort_keys=True)
    return state if len(text) <= 20_000 else {"sha256": hashlib.sha256(text.encode()).hexdigest(), "characters": len(text)}


class CustomStep:
    """A transform written in the study (platform design §53): its state from a fit on the training rows, applied one
    day at a time, so no call sees two days. `custom` asks the method (raqs.custom_methods.MethodRun.ask)."""

    def __init__(self, specification, custom):
        self.specification, self.custom = specification, custom

    def fit(self, x, index, names):
        from raqs.clock import key

        if self.custom is None:
            raise Refusal("custom_method_missing", f"The run did not carry the custom transform {self.specification.method}")
        self.names = names
        self.state = self.custom(self.specification.method, {
            "dates": [key(stamp) for stamp in index.get_level_values("datetime")],
            "codes": [str(code) for code in index.get_level_values("instrument")],
            "features": names,
            "X": x.tolist(),
            "parameters": self.specification.parameters,
        }, "fit")
        return self

    def transform(self, x, index):
        rows = None
        for day, codes, positions in _days(index):
            out = np.asarray(self.custom(self.specification.method, {"state": self.state, "date": day, "codes": codes, "features": self.names, "X": x[positions].tolist(), "parameters": self.specification.parameters}, "transform"), dtype=float)
            if rows is None:
                rows = np.full((len(x), out.shape[1]), np.nan)
            if out.shape[1] != rows.shape[1]:
                raise Refusal("transform_dimension_changed", "A custom transform gave a different number of outputs on another day")
            rows[positions] = out
        return rows if rows is not None else np.empty((0, 0))

    def __getstate__(self):
        # Kept with a fitted model's file: the state, not the run's live method sessions.
        return {key: value for key, value in self.__dict__.items() if key != "custom"}


class FeatureTransforms:
    def __init__(self, specifications, custom=None):
        self.specifications = specifications
        self.custom = custom
        self.steps = []
        self.metadata = []

    def __getstate__(self):
        return {key: value for key, value in self.__dict__.items() if key != "custom"}

    def fit(self, frame):
        x = frame.to_numpy(dtype=float)
        names = list(frame.columns)
        for specification in self.specifications:
            original = list(names)
            if specification.kind == "custom":
                step = CustomStep(specification, self.custom).fit(x, frame.index, names)
                x = step.transform(x, frame.index)
                names = [f"custom:{i + 1}" for i in range(x.shape[1])]
                self.steps.append((None, step))
                self.metadata.append({"kind": "custom", "method": specification.method, "input_features": original, "output_features": names, "state": kept_state(step.state)})
                continue
            scaler = StandardScaler() if specification.standardize else StandardScaler(with_std=False)
            x = scaler.fit_transform(x)
            rank = int(np.linalg.matrix_rank(x))
            if rank == 0:
                raise Refusal("transform_rank", "All training features are constant")
            if specification.kind == "orthogonal":
                transformer = Orthogonalizer(specification.drop_degenerate).fit(x)
                names = [f"orthogonal:{names[i]}" for i in transformer.retained]
                fitted = {"matrix": transformer.matrix.tolist(), "retained": transformer.retained}
            elif specification.kind == "zca":
                transformer = SymmetricWhitening(specification).fit(x)
                names = [f"zca:{names[i]}" for i in transformer.retained]
                fitted = {
                    "matrix": transformer.matrix.tolist(),
                    "retained": transformer.retained,
                    "raw_eigenvalues": transformer.eigenvalues.tolist(),
                    "eigenvalue_floor": transformer.floor,
                    "training_output_covariance": np.cov(transformer.transform(x), rowvar=False).tolist(),
                    "basis": "Symmetric whitening on the retained original coordinates; regularization is explicit and may prevent exact unit covariance",
                }
            else:
                components = specification.components or min(x.shape)
                if components > rank and not specification.drop_degenerate:
                    raise Refusal("transform_rank", "Requested components exceed the training feature rank")
                transformer = PCA(
                    n_components=min(components, rank),
                    whiten=specification.kind == "whiten",
                    svd_solver="full",
                )
                transformer.fit(x)
                names = [f"{specification.kind}:{i + 1}" for i in range(transformer.n_components_)]
                fitted = {
                    "components": transformer.components_.tolist(),
                    "explained_variance": transformer.explained_variance_.tolist(),
                    "explained_variance_ratio": transformer.explained_variance_ratio_.tolist(),
                }
            x = transformer.transform(x)
            self.steps.append((scaler, transformer))
            self.metadata.append(
                {
                    "kind": specification.kind,
                    "input_features": original,
                    "output_features": names,
                    "training_rank": rank,
                    "training_mean": scaler.mean_.tolist(),
                    "training_scale": scaler.scale_.tolist() if scaler.scale_ is not None else None,
                    **fitted,
                }
            )
        self.output_features = names
        return self

    def transform(self, frame):
        x = frame.to_numpy(dtype=float)
        for scaler, transformer in self.steps:
            x = transformer.transform(x, frame.index) if scaler is None else transformer.transform(scaler.transform(x))
        return pd.DataFrame(x, index=frame.index, columns=self.output_features)

const STOPWORDS = new Set("a an the and or of to in on at by for with from into as is are was were be been it its this that these those what which when where how why who do does did done can could should would will may might your you our we us me my i his her their them they there here then than so not no yes please".split(" "));

const singular = (term: string) => (term.length > 4 && term.endsWith("ies") ? `${term.slice(0, -3)}y` : term.length > 3 && term.endsWith("s") && !term.endsWith("ss") ? term.slice(0, -1) : term);

/** The lexical terms shared by tool and roster discovery. Han runs contribute overlapping pairs. */
export function searchTerms(text: string): string[] {
  const latin = text.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(term => term.length > 1 && !STOPWORDS.has(term)).map(singular);
  const han: string[] = [];
  for (const run of text.match(/\p{Script=Han}+/gu) ?? []) {
    const chars = [...run];
    if (chars.length === 1) han.push(run);
    else for (let i = 0; i < chars.length - 1; i++) han.push(`${chars[i]}${chars[i + 1]}`);
  }
  return [...latin, ...han];
}

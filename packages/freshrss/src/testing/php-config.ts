/*
 * Reads the array a generated FreshRSS config file returns, so tests judge the settings the engine will read rather
 * than the text they are written in. Handles what the generated files use: nested arrays (a list, or a map when its
 * entries have keys), quoted strings, numbers, booleans, and PHP constants (read as their names).
 */
export function parsePhpConfig(php: string): Record<string, unknown> {
  const source = php.replace(/^<\?php/, "").replace(/^\s*\/\/.*$/gm, "");
  const tokens = source.match(/'(?:[^'\\]|\\.)*'|=>|[[\],;]|-?\d+(?:\.\d+)?|[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
  let at = 0;
  const next = (): string => {
    const token = tokens[at++];
    if (token === undefined) throw new Error("the config ends in the middle of a value");
    return token;
  };
  const value = (): unknown => {
    const token = next();
    if (token === "[") {
      const list: unknown[] = [];
      const map: Record<string, unknown> = {};
      let keyed = false;
      while (tokens[at] !== "]") {
        const first = value();
        if (tokens[at] === "=>") {
          at++;
          keyed = true;
          map[String(first)] = value();
        } else {
          list.push(first);
        }
        if (tokens[at] === ",") at++;
      }
      at++;
      return keyed ? map : list;
    }
    if (token.startsWith("'")) return token.slice(1, -1).replace(/\\(['\\])/g, "$1");
    if (token === "true" || token === "false") return token === "true";
    if (/^-?\d/.test(token)) return Number(token);
    return token;
  };
  if (next() !== "return") throw new Error("the config does not start with return");
  const result = value();
  if (typeof result !== "object" || result === null || Array.isArray(result)) throw new Error("the config does not return a map");
  return result as Record<string, unknown>;
}

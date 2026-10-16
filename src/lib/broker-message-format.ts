/** Validate a copy, then only replace whitespace between JSON tokens. Numbers
 * and quoted string lexemes never make a parse/stringify round trip. */
export function formatBrokerJson(input: string): string {
    JSON.parse(input);
    const tokens = input.match(/"(?:[^"\\]|\\[\s\S])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[{}\[\],:]/g) ?? [];
    let depth = 0, output = "";
    const newline = () => "\n" + "  ".repeat(depth);
    tokens.forEach((token, i) => {
        if (token === "{" || token === "[") {
            output += token;
            depth++;
            if (tokens[i + 1] !== "}" && tokens[i + 1] !== "]")
                output += newline();
        }
        else if (token === "}" || token === "]") {
            depth--;
            if (tokens[i - 1] !== "{" && tokens[i - 1] !== "[")
                output += newline();
            output += token;
        }
        else if (token === ",")
            output += token + newline();
        else if (token === ":")
            output += ": ";
        else
            output += token;
    });
    return output;
}

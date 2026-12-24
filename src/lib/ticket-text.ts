/** Ticket text has LF or CRLF boundaries only. Never normalize into authority. */
export function validateTicketText(text: string): string {
  // eslint-disable-next-line no-control-regex -- Reject legacy/Unicode separator controls explicitly.
  if (/[\v\f\x1c-\x1e\x85\u2028\u2029]|\r(?!\n)/u.test(text)) {
    throw new Error("Ambiguous ticket line boundary; only LF or CRLF is supported");
  }
  return text;
}

export function ticketTextLines(text: string, keepEnds = false): string[] {
  const parts = validateTicketText(text).split("\n");
  const lines = parts.slice(0, -1).map(part => part + "\n");
  if (parts.at(-1)) lines.push(parts.at(-1)!);
  return keepEnds ? lines : lines.map(line => line.replace(/\r?\n$/, ""));
}

export function ticketField(text: string, name: string): string {
  const matches = ticketTextLines(text).filter(line => line.startsWith(name + ":"));
  if (matches.length > 1) throw new Error("Duplicate ticket field: " + name);
  return matches[0]?.slice(name.length + 1).trim() ?? "";
}

// Embedded service and standalone recipe helpers use this exact pure grammar.
// Parser-only tests require the recipe copies to match; no runtime dependency
// is added to installed transition/recovery helpers.
export const TICKET_TEXT_PYTHON = String.raw`
def validate_ticket_text(text):
    if re.search(r"[\v\f\x1c-\x1e\x85\u2028\u2029]|\r(?!\n)", text):
        raise ValueError("Ambiguous ticket line boundary; only LF or CRLF is supported")
    return text

def ticket_lines(text, keepends=False):
    parts = validate_ticket_text(text).split("\n")
    lines = [part + "\n" for part in parts[:-1]]
    if parts[-1]: lines.append(parts[-1])
    return lines if keepends else [line.removesuffix("\n").removesuffix("\r") for line in lines]
`;

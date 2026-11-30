// What a real message gives a new one to start from. The server's text is taken byte for byte where it can
// be; anything this page had to parse may have changed a number, and says so.

export interface TemplateBody {
  body: string
  /** The server's own text: no number has changed. */
  literal: boolean
}

/** The JSON a person starts from: the message's own text when there is one, else what was parsed of it. */
export function templateBody({ text, value }: { text?: string; value?: unknown }): TemplateBody {
  return text === undefined ? { body: JSON.stringify(value, null, 2), literal: false } : { body: text, literal: true }
}

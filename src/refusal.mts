/**
 * An expected "no": what a command refuses, said in one message without a stack trace. `exitCode` is 1
 * unless the refusal means something else (3: the command's effect holds, only the report to Core failed).
 */
export class PhisSiteRefusal extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode = 1, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "PhisSiteRefusal";
    this.exitCode = exitCode;
  }
}

/** `text` as a sentence: Core's sentences bring their own end, its short reasons none. */
export function closePhisSentence(text: string) {
  return /[.!?]$/u.test(text) ? text : `${text}.`;
}

/** The exit code of a command whose work is done while its report to Core is not. */
export const PHIS_SITE_EXIT_REPORT_FAILED = 3;

const sensitiveReasonPatterns = [
  /[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/iu,
  /\b(?:phone|telephone|tel)\b.{0,12}\+?\d[\d\s().-]{6,14}\d/iu,
  /\+\d[\d\s().-]{6,14}\d/iu,
  /(?:\(\d{3,4}\)[-. ]?\d{3}[-. ]\d{3,4}|\b\d{3,4}[-. ]\d{3}[-. ]\d{3,4})\b/iu,
  /\b0\d{9,10}\b/iu,
  /\b1?[2-9]\d{2}[2-9]\d{6}\b/u,
  /\b(?:password|passwd|token|secret|authorization|api[_ -]?key|access[_ -]?key|private[_ -]?key)\b/iu,
  /\b[a-z][a-z0-9+.-]*:\/\/[^/\s?#]*:[^/\s?#]*@/iu,
  /\bbearer\s+\S+/iu,
  /\b(?:sk_(?:live|test)_|gh[opusr]_|glpat-)[A-Za-z0-9_-]{8,}/iu,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/iu,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/iu,
];

export function containsSensitiveReasonContent(reason: string): boolean {
  return sensitiveReasonPatterns.some((pattern) => pattern.test(reason));
}

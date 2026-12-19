// Text with its ids, numbers and whitespace runs taken out, so two messages that
// differ only in those compare equal: "task b3dzfglw4 completed" and
// "task bqyh0yi1q completed" normalize to the same string. Structural rules
// first: task/tool ids and task output paths are ids even when they contain
// no digits (e.g. "bepwhfzgs"), so the digit rule alone misses them.
export function normalizeIds(text) {
  return String(text || '').toLowerCase()
    .replace(/<task-id>[^<]*<\/task-id>/g, '<task-id>#</task-id>')
    .replace(/<tool-use-id>[^<]*<\/tool-use-id>/g, '<tool-use-id>#</tool-use-id>')
    .replace(/tasks[\\/][a-z0-9_-]+\.output/g, 'tasks/#.output')
    .replace(/[a-z0-9]*\d[a-z0-9]*/g, '#')
    .replace(/\s+/g, ' ')
    .trim();
}

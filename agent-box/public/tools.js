// Turns raw tool calls into short human-readable lines. Shared by the server and the browser.
(function (root) {
  const short = (s, n = 60) => { s = String(s || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
  const base = (p) => String(p || '').split('/').slice(-2).join('/');
  function summarizeTool(name, i) {
    i = i || {};
    switch (name) {
      case 'Write': return 'created ' + base(i.file_path);
      case 'Edit': case 'MultiEdit': return 'edited ' + base(i.file_path);
      case 'NotebookEdit': return 'edited ' + base(i.notebook_path);
      case 'Read': return 'read ' + base(i.file_path);
      case 'Bash': return 'ran ' + short(i.command, 70);
      case 'Glob': return 'listed ' + short(i.pattern);
      case 'Grep': return 'searched for ' + short(i.pattern);
      case 'WebSearch': return 'searched the web: ' + short(i.query);
      case 'WebFetch': return 'opened ' + short(i.url);
      case 'Task': case 'Agent': return 'delegated: ' + short(i.description);
      case 'TodoWrite': return 'updated its plan';
      default:
        if (/^mcp__playwright/.test(name)) return 'browser: ' + name.replace(/^mcp__playwright__browser_/, '').replace(/_/g, ' ');
        return name;
    }
  }
  if (typeof module !== 'undefined') module.exports = { summarizeTool }; else root.summarizeTool = summarizeTool;
})(typeof window !== 'undefined' ? window : globalThis);

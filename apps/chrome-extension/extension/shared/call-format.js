// Formatting and pure helpers for saved calls.
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const pad = (n) => String(n).padStart(2, '0');
  const date = (ms) => new Date(ms);
  const dayKey = (ms) => { const d = date(ms); return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`; };
  const dateLabel = (ms) => { const d = date(ms); return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`; };
  const clock = (ms, seconds = false) => { const d = date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}${seconds ? `:${pad(d.getSeconds())}` : ''}`; };
  const api = {
    meetCodeOf(url) {
      try {
        const u = new URL(url);
        if (u.protocol !== 'https:' || u.hostname !== 'meet.google.com' || u.port || u.username || u.password) return null;
        const m = u.pathname.match(/^\/([a-z]{3,4}-[a-z]{3,4}-[a-z]{3,4})(?:\/.*)?$/i);
        return m ? m[1] : null;
      } catch { return null; }
    },
    phraseOf(segment) {
      if (!segment || segment.isFinal !== true || typeof segment.text !== 'string') return null;
      const text = segment.text.trim();
      if (!text || !['lead', 'rep'].includes(segment.track)) return null;
      return { track: segment.track, at: segment.startMs, endMs: segment.endMs, text };
    },
    sortPhrases(phrases) { return [...phrases].sort((a, b) => a.at - b.at || a.seq - b.seq); },
    formatTime(ms) { return clock(ms); },
    formatClock(ms) { return clock(ms, true); },
    formatDuration(ms) {
      if (ms < 30000) return '<1 min';
      const mins = Math.round(ms / 60000);
      if (mins < 60) return `${mins} min`;
      return `${Math.floor(mins / 60)} h ${pad(mins % 60)} min`;
    },
    durationOf(call) { return call.status === 'open' ? null : call.endedAt - call.startedAt; },
    formatSize(bytes) {
      const mb = bytes / 1048576;
      if (mb === 0) return '0 MB';
      if (mb < 0.1) return '<0.1 MB';
      return `${mb.toFixed(1)} MB`;
    },
    dayLabel(ms, now) {
      const today = date(now); const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
      if (dayKey(ms) === dayKey(now)) return 'Today';
      if (dayKey(ms) === dayKey(yesterday.getTime())) return 'Yesterday';
      return dateLabel(ms);
    },
    groupByDay(calls, now) {
      const groups = [];
      for (const call of calls) {
        const label = api.dayLabel(call.startedAt, now);
        let group = groups.at(-1);
        if (!group || group.label !== label) { group = { label, calls: [] }; groups.push(group); }
        group.calls.push(call);
      }
      return groups;
    },
    fileName(call) {
      const d = date(call.startedAt);
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}_${call.callId.replace(/[\\/:*?"<>|]/g, '_')}.md`;
    },
    // The title of a call: the first line of the file without "# " (docs/design/saved-transcripts.md, "Как форматируем").
    // An open call has no end yet: only the start.
    callTitle(call) {
      const meet = call.meetCode ? `, Meet ${call.meetCode}` : '';
      if (call.status === 'open' || call.endedAt == null) return `Call, ${dateLabel(call.startedAt)}, from ${clock(call.startedAt)}${meet}`;
      const sameDay = dayKey(call.startedAt) === dayKey(call.endedAt);
      const span = sameDay ? `${clock(call.startedAt)}–${clock(call.endedAt)}` : `${clock(call.startedAt)} – ${dateLabel(call.endedAt)}, ${clock(call.endedAt)}`;
      return `Call, ${dateLabel(call.startedAt)}, ${span} (${api.formatDuration(call.endedAt - call.startedAt)})${meet}`;
    },
    fileText(call, phrases) {
      const lines = api.sortPhrases(phrases).map((p) => `[${api.formatClock(p.at)}] ${p.track === 'lead' ? 'Lead' : 'You'}: ${p.text}`);
      return `# ${api.callTitle(call)}\n\n${lines.join('\n')}\n`;
    },
    planSweep(calls, currentCallId, now) {
      const close = []; const drop = [];
      for (const call of calls) {
        if (call.status === 'open' && call.callId !== currentCallId) {
          if (call.phraseCount > 0) close.push({ callId: call.callId, endedAt: call.lastPhraseAt });
          else drop.push(call.callId);
        } else if (call.status === 'closed' && call.phraseCount === 0 && now - call.endedAt > BC.config.CALLS_EMPTY_GRACE_MS) drop.push(call.callId);
      }
      return { close, drop };
    },
  };
  BC.callFormat = api;
})();

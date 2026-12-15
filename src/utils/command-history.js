'use strict';

// Recognizable application output is not a new gameplay instruction. This also
// prevents a pasted terminal transcript from repeatedly preempting a real build.
function isTranscriptLine(value) {
  const text = String(value || '').replace(/\x1b\[[0-9;]*m/g, '').trim();
  return /^\[(?:THOUGHT|PLAN|SUMMARY|CHECK|LEARNED|SKILL|PLAYBOOK|VOYAGER|BRAIN|CONNECTED|DISCONNECTED|TASK (?:STARTED|COMPLETED|FAILED|CANCELLED)|AI REVIEW)\](?:\s|$)/i.test(text)
    || /^(?:[a-zA-Z0-9_]+>\s*)?\d{2}:\d{2}:\d{2}\s+(?:info|warn|error|debug):/i.test(text)
    || /^\{\s*"level"\s*:\s*"(?:info|warn|error|debug)"/i.test(text)
    || /^PS\s+[A-Za-z]:\\[^>]*>/i.test(text)
    || /^(?:Verified in (?:inventory|world)\b|Objective completed(?: and verified)?[.!]?\s*$)/i.test(text);
}

module.exports = { isTranscriptLine };

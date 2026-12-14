'use strict';
function report(engine) {
  return { groups: [...engine.groups.values()].map(g => ({ app: g.name, kind: g.kind,
    capture: g.capture, render: g.render,
    confidence: ['native', 'vdi'].includes(g.kind) ? 'high' : 'medium',
    reason: ['native', 'vdi'].includes(g.kind) ? 'sustained-conferencing-duplex' : 'ambiguous-duplex-confirmation-required',
    state: g.missing !== null ? 'potential-end' : g.detected ? 'detected' : 'potential-meeting' })) };
}
module.exports = { report };

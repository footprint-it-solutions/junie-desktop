'use strict';

(function exposeSlashCommands(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.JunieSlashCommands = api;
}(typeof window !== 'undefined' ? window : globalThis, () => {
  function parseAppCommand(text) {
    const match = String(text || '').trim().match(/^\/(model|reasoning|effort)(?:[ \t]+([^\r\n]*))?$/i);
    if (!match) return null;
    return { command: match[1].toLocaleLowerCase(), argument: match[2] || '' };
  }

  function normalizeAvailableCommands(commands, reservedNames = []) {
    const reserved = new Set(reservedNames.map((name) => String(name).replace(/^\//, '').toLocaleLowerCase()));
    return (Array.isArray(commands) ? commands : []).filter((command) => {
      if (!command || typeof command.name !== 'string') return false;
      if (command.type && command.type !== 'command') return false;
      return !reserved.has(command.name.replace(/^\//, '').toLocaleLowerCase());
    }).map((command) => ({
      name: String(command.name).replace(/^\//, ''),
      description: String(command.description || command.input?.hint || ''),
    }));
  }

  return { parseAppCommand, normalizeAvailableCommands };
}));

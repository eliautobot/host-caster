// The built-in tool source: look-ups, Host-Caster's own data, other accounts and the approvals. Registered once
// at import; an MCP source or a plug-in calls registerSource the same way.
import { approveTool, cancelTool } from '../approval';
import { registerSource } from '../registry';
import type { ToolSource } from '../types';
import { connectedTools } from './connected';
import { appTools } from './app';
import { lookupTools } from './lookups';
import { outsideTools } from './outside';
import { phoneTools } from './phone';

export const builtinSource: ToolSource = {
  id: 'builtin',
  tools: (env) => [...phoneTools(env), ...lookupTools(), ...appTools(), ...outsideTools(), ...connectedTools(), approveTool, cancelTool],
};

registerSource(builtinSource);

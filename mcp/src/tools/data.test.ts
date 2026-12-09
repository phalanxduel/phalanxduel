import { describe, expect, it, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

vi.mock('../db.js', () => ({ db: {} }));

import { registerDataTools } from './data.js';

describe('MCP data auth tools', () => {
  it('registers email-optional user_register, handle-aware user_login, and recovery tools', () => {
    const server = new McpServer({ name: 'test-mcp', version: '0.0.1' });
    const registerSpy = vi.spyOn(server, 'registerTool');

    registerDataTools(server);

    const calls = registerSpy.mock.calls as unknown as Array<
      [string, { inputSchema?: Record<string, { isOptional?: () => boolean }> }]
    >;

    const registerTool = calls.find(([name]) => name === 'user_register');
    expect(registerTool).toBeDefined();
    expect(registerTool?.[1]?.inputSchema?.email?.isOptional?.()).toBe(true);

    const loginTool = calls.find(([name]) => name === 'user_login');
    expect(loginTool).toBeDefined();
    expect(loginTool?.[1]?.inputSchema?.identifier).toBeDefined();
    expect(loginTool?.[1]?.inputSchema?.email?.isOptional?.()).toBe(true);

    expect(calls.some(([name]) => name === 'user_recover')).toBe(true);
    expect(calls.some(([name]) => name === 'user_recovery_codes_regenerate')).toBe(true);
  });
});

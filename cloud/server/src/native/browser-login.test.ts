import { beforeEach, describe, expect, it, vi } from 'vitest';

// The MicroVM API, faked: the VM the route names, and the grant tokens asked for.
const sent: { name: string; input: Record<string, unknown> }[] = [];
vi.mock('@aws-sdk/client-lambda-microvms', () => {
  class Command { constructor(readonly input: Record<string, unknown>) {} }
  class GetMicrovmCommand extends Command {}
  class CreateMicrovmAuthTokenCommand extends Command {}
  class LambdaMicrovmsClient {
    async send(command: Command) {
      sent.push({ name: command.constructor.name, input: command.input });
      if (command instanceof GetMicrovmCommand) {
        return { imageArn: 'arn:image', state: 'RUNNING', microvmId: 'vm-1', imageVersion: (command.input as { v?: string }).v ?? currentVersion, endpoint: 'vm-1.lambda-microvms.us-east-1.on.aws' };
      }
      return { authToken: { 'X-aws-proxy-auth': 'token' } };
    }
  }
  return { GetMicrovmCommand, CreateMicrovmAuthTokenCommand, LambdaMicrovmsClient };
});
let currentVersion = '12.0';
const { browserLoginGrant } = await import('./browser-login.js');
const route = (imageVersion: string) => ({ installationId: 55, workerId: 'managed-codex-55', microvmId: 'vm-1', imageVersion, generation: 'g', controlSecretArn: 'arn:aws:secretsmanager:us-east-1:1:secret:c' });
const grantedPorts = () => sent.filter((c) => c.name === 'CreateMicrovmAuthTokenCommand').map((c) => (c.input.allowedPorts as { port: number }[])[0]!.port);

describe('sign-in grants per CLI port', () => {
  beforeEach(() => { sent.length = 0; });

  it("opens Claude's 8081 and Codex's 8082 on an image with a port per CLI", async () => {
    currentVersion = '12.0';
    expect(await browserLoginGrant('arn:image', route('12.0'))!()).toMatchObject({ port: 8081, url: 'wss://vm-1.lambda-microvms.us-east-1.on.aws/claude-login' });
    const codex = await browserLoginGrant('arn:image', route('12.0'), '/codex-login', async () => 8082)!();
    expect(codex).toMatchObject({ port: 8082, url: 'wss://vm-1.lambda-microvms.us-east-1.on.aws/codex-login' });
    expect(codex).not.toHaveProperty('legacyPort');
    expect(grantedPorts()).toEqual([8081, 8082]);
  });

  it('keeps a Codex session retained on an image from before the split on 8081, flagged legacy', async () => {
    // Deploy: the latest image is 12.0, but this live Codex VM is on 11.0, which listens on 8081.
    currentVersion = '11.0';
    const portFor = vi.fn(async (v: string) => (v === '11.0' ? 8081 : 8082));
    const codex = await browserLoginGrant('arn:image', route('11.0'), '/codex-login', portFor)!();
    expect(portFor).toHaveBeenCalledWith('11.0');
    expect(codex).toMatchObject({ port: 8081, legacyPort: true });
    expect(grantedPorts()).toEqual([8081]);
  });

  it('never grants a port that is neither listener', async () => {
    currentVersion = '12.0';
    await expect(browserLoginGrant('arn:image', route('12.0'), '/codex-login', async () => 9000)!()).rejects.toThrow('Unexpected sign-in port');
    expect(grantedPorts()).toEqual([]);
  });
});

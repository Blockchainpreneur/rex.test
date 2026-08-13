// Audit M9 — the CCTP/Arbitrum/HL endpoints must be env-overridable so a
// private/rate-limit-friendly host (or a devnet/testnet host for staged
// certification) can replace the public defaults without a code change. The
// public defaults throttle under real load, which is a live-path risk.

import { afterEach, describe, expect, it, vi } from 'vitest';

const SAVED = { ...process.env };

afterEach(() => {
  process.env = { ...SAVED };
  vi.resetModules();
});

describe('fund endpoint overrides (audit M9)', () => {
  it('ARB_RPC_URL honors the env override, default stays public', async () => {
    process.env.ARB_RPC_URL = 'https://arb.private.example/rpc';
    vi.resetModules();
    const { ARB_RPC_URL, ARB_RPC_URL_DEFAULT } = await import('../src/fund/evm.js');
    expect(ARB_RPC_URL).toBe('https://arb.private.example/rpc');
    expect(ARB_RPC_URL_DEFAULT).toBe('https://arb1.arbitrum.io/rpc');
  });

  it('ARB_RPC_URL falls back to the public default when unset', async () => {
    delete process.env.ARB_RPC_URL;
    vi.resetModules();
    const { ARB_RPC_URL, ARB_RPC_URL_DEFAULT } = await import('../src/fund/evm.js');
    expect(ARB_RPC_URL).toBe(ARB_RPC_URL_DEFAULT);
    expect(ARB_RPC_URL).toBe('https://arb1.arbitrum.io/rpc');
  });

  it('IRIS_API honors FUND_IRIS_URL (e.g. the sandbox host for devnet cert)', async () => {
    process.env.FUND_IRIS_URL = 'https://iris-api-sandbox.circle.com';
    vi.resetModules();
    const { IRIS_API } = await import('../src/fund/cctp.js');
    expect(IRIS_API).toBe('https://iris-api-sandbox.circle.com');
  });

  it('IRIS_API falls back to the production host when unset', async () => {
    delete process.env.FUND_IRIS_URL;
    vi.resetModules();
    const { IRIS_API } = await import('../src/fund/cctp.js');
    expect(IRIS_API).toBe('https://iris-api.circle.com');
  });

  it('HL transport passes apiUrl + isTestnet from env to the SDK', async () => {
    process.env.FUND_HL_API_URL = 'https://hl.private.example';
    process.env.FUND_HL_TESTNET = '1';
    vi.resetModules();
    const captured: Array<Record<string, unknown>> = [];
    vi.doMock('@nktkas/hyperliquid', () => ({
      HttpTransport: class {
        constructor(opts: Record<string, unknown>) {
          captured.push(opts);
        }
      },
      InfoClient: class {
        constructor() {}
      },
      ExchangeClient: class {
        constructor() {}
      },
    }));
    const { sdkPorts } = await import('../src/fund/hlLive.js');
    // 32-byte hex agent key (never a real key)
    sdkPorts(`0x${'11'.repeat(32)}`);
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({ apiUrl: 'https://hl.private.example', isTestnet: true });
    vi.doUnmock('@nktkas/hyperliquid');
  });

  it('HL transport defaults to mainnet with no apiUrl when env unset', async () => {
    delete process.env.FUND_HL_API_URL;
    delete process.env.FUND_HL_TESTNET;
    vi.resetModules();
    const captured: Array<Record<string, unknown>> = [];
    vi.doMock('@nktkas/hyperliquid', () => ({
      HttpTransport: class {
        constructor(opts: Record<string, unknown>) {
          captured.push(opts);
        }
      },
      InfoClient: class {
        constructor() {}
      },
      ExchangeClient: class {
        constructor() {}
      },
    }));
    const { sdkPorts } = await import('../src/fund/hlLive.js');
    sdkPorts(`0x${'22'.repeat(32)}`);
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({ apiUrl: undefined, isTestnet: false });
    vi.doUnmock('@nktkas/hyperliquid');
  });
});

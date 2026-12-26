import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { getAddress, keccak256, parseEventLogs, toHex, zeroAddress, zeroHash, type Address, type Hex } from 'viem';

/** Small seeded generator, so that a failing sequence can be replayed from its seed. */
function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    below: (n: number) => Math.floor(next() * n),
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)],
  };
}

void describe('VeilTab invariants', async function () {
  const { fhevm, viem } = await network.create();
  const [agent, alice, bob, carol, dave, auditor, nextAuditor, treasury, stranger] = await viem.getWalletClients();
  const publicClient = await viem.getPublicClient();
  type Wallet = typeof alice;
  const FUNDS = 1_000_000n;

  async function setup(clients: Wallet[]) {
    const usdc = await viem.deployContract('MockUSDC');
    const cusdc = await viem.deployContract('MockConfidentialUSDC', [usdc.address]);
    const tab = await viem.deployContract('VeilTab', [cusdc.address, agent.account.address, 0n]);
    for (const { account } of clients) {
      await usdc.write.mint([account.address, FUNDS]);
      await usdc.write.approve([cusdc.address, FUNDS], { account });
      await cusdc.write.wrap([account.address, FUNDS], { account });
      const now = (await publicClient.getBlock()).timestamp;
      await cusdc.write.setOperator([tab.address, Number(now) + 30 * 86400], { account });
    }
    const input = (value: bigint, user: Wallet) =>
      fhevm.helpers.encryptUint64({ value, contractAddress: tab.address, userAddress: user.account.address });
    async function deposit(client: Wallet, amount: bigint) {
      const { externalEuint64, inputProof } = await input(amount, client);
      return tab.write.deposit([externalEuint64, inputProof], { account: client.account });
    }
    let requests = 0;
    async function charge(client: Address, price: bigint, id: Hex = keccak256(toHex(`request-${String(requests++)}`))) {
      const { externalEuint64, inputProof } = await input(price, agent);
      return tab.write.charge([client, externalEuint64, inputProof, id], { account: agent.account });
    }
    /** The value behind a handle, whoever may decrypt it. An unset handle counts as zero. */
    const clear = (handle: Hex) =>
      handle === zeroHash ? Promise.resolve(0n) : fhevm.cleartextDb.readUint64({ euint64: handle });
    const as = (who: Wallet, handle: Hex, contractAddress: Address = tab.address) =>
      fhevm.helpers.decryptUint64({ euint64: handle, contractAddress, userAddress: who.account.address });
    const logsOf = async (hash: Hex) =>
      parseEventLogs({ abi: tab.abi, logs: (await publicClient.getTransactionReceipt({ hash })).logs });
    return { usdc, cusdc, tab, input, deposit, charge, clear, as, logsOf };
  }

  for (const seed of [2, 3, 20261226]) {
    void it(`keeps its books through 160 random steps (seed ${String(seed)})`, async function () {
      const clients = [alice, bob, carol, dave];
      const s = await setup(clients);
      const rng = random(seed);
      const key = (w: Wallet) => getAddress(w.account.address);

      const wallet = new Map(clients.map((c) => [key(c), FUNDS]));
      const credit = new Map(clients.map((c) => [key(c), 0n]));
      const spent = new Map(clients.map((c) => [key(c), 0n]));
      const charges = new Map(clients.map((c) => [key(c), 0n]));
      const lastOk = new Map<Address, boolean>();
      const paidOut = new Map<Address, bigint>();
      const reports: { total: bigint; released: boolean; auditor: Address }[] = [];
      let revenue = 0n;
      let lifetime = 0n;
      let periodRevenue = 0n;
      let payers = new Set<Address>();
      let currentAuditor: Address = zeroAddress;
      const trail: string[] = [];
      const at = (book: Map<Address, bigint>, who: Address) => book.get(who) ?? 0n;
      for (const c of clients) {
        await s.deposit(c, 300_000n);
        wallet.set(key(c), FUNDS - 300_000n);
        credit.set(key(c), 300_000n);
      }

      async function check() {
        const context = `seed ${String(seed)} after: ${trail.slice(-6).join(' | ')}`;
        let held = 0n;
        for (const c of clients) {
          const a = key(c);
          assert.equal(await s.clear(await s.tab.read.creditOf([a])), credit.get(a), `credit ${context}`);
          assert.equal(await s.clear(await s.tab.read.spentOf([a])), spent.get(a), `spent ${context}`);
          assert.equal(await s.tab.read.chargeCount([a]), charges.get(a), `charge count ${context}`);
          assert.equal(
            await s.clear(await s.cusdc.read.confidentialBalanceOf([a])),
            wallet.get(a),
            `wallet ${context}`,
          );
          if (lastOk.has(a)) {
            const ok = await fhevm.cleartextDb.readBool({ ebool: await s.tab.read.lastChargeOk([a]) });
            assert.equal(ok, lastOk.get(a), `last outcome ${context}`);
          }
          held += at(credit, a);
        }
        assert.equal(await s.clear(await s.tab.read.revenue()), revenue, `revenue ${context}`);
        assert.equal(await s.clear(await s.tab.read.lifetimeRevenue()), lifetime, `lifetime revenue ${context}`);
        const counted = await fhevm.cleartextDb.readUint32({ euint32: await s.tab.read.periodPayers() });
        assert.equal(counted, payers.size, `paying clients ${context}`);
        // Every unit the tab holds belongs to a client or to the agent, and nothing else does.
        const inTab = await s.clear(await s.cusdc.read.confidentialBalanceOf([s.tab.address]));
        assert.equal(inTab, held + revenue, `tokens held ${context}`);
        assert.equal(BigInt(reports.length), await s.tab.read.reportCount(), `report count ${context}`);
        // What was reported, plus what the open period holds, is everything ever earned.
        const reported = reports.reduce((sum, r) => sum + r.total, 0n);
        assert.equal(reported + periodRevenue, lifetime, `reports ${context}`);
        for (const [to, amount] of paidOut) {
          assert.equal(await s.clear(await s.cusdc.read.confidentialBalanceOf([to])), amount, `payout ${context}`);
        }
      }

      for (let step = 0; step < 160; step++) {
        const client = rng.pick(clients);
        const a = key(client);
        const action = rng.pick([
          ...Array<'charge'>(9).fill('charge'),
          'deposit',
          'deposit',
          'deposit',
          'close tab',
          'pay out',
          'auditor',
          'close period',
        ] as const);
        if (action === 'deposit') {
          // Sometimes more than the wallet holds: the token then moves nothing.
          const amount = rng.pick([0n, 1n, BigInt(rng.below(400_000)), at(wallet, a), at(wallet, a) + 1n]);
          trail.push(`deposit ${String(amount)}`);
          await s.deposit(client, amount);
          const received = amount <= at(wallet, a) ? amount : 0n;
          wallet.set(a, at(wallet, a) - received);
          credit.set(a, at(credit, a) + received);
        } else if (action === 'charge') {
          const price = rng.pick([
            0n,
            1n,
            BigInt(rng.below(90_000)),
            at(credit, a),
            at(credit, a) + 1n,
            2n ** 64n - 1n,
          ]);
          trail.push(`charge ${String(price)}`);
          await s.charge(a, price);
          const ok = price <= at(credit, a);
          const debit = ok ? price : 0n;
          credit.set(a, at(credit, a) - debit);
          spent.set(a, at(spent, a) + debit);
          charges.set(a, at(charges, a) + 1n);
          lastOk.set(a, ok);
          revenue += debit;
          lifetime += debit;
          periodRevenue += debit;
          if (debit !== 0n) payers.add(a);
        } else if (action === 'close tab') {
          trail.push('close tab');
          await s.tab.write.closeTab({ account: client.account });
          wallet.set(a, at(wallet, a) + at(credit, a));
          credit.set(a, 0n);
        } else if (action === 'pay out') {
          const to = key(rng.pick([agent, treasury]));
          trail.push('pay out');
          await s.tab.write.withdrawRevenue([to], { account: agent.account });
          paidOut.set(to, (paidOut.get(to) ?? 0n) + revenue);
          revenue = 0n;
        } else if (action === 'auditor') {
          currentAuditor = rng.pick([key(auditor), key(auditor), key(nextAuditor), key(nextAuditor), zeroAddress]);
          trail.push('auditor');
          await s.tab.write.setAuditor([currentAuditor], { account: agent.account });
        } else if (currentAuditor === zeroAddress) {
          trail.push('close period without auditor');
          await assert.rejects(s.tab.write.closePeriod({ account: agent.account }), /NoAuditor/);
        } else {
          trail.push(`close period with ${String(payers.size)} paying`);
          await s.tab.write.closePeriod({ account: agent.account });
          const released = payers.size >= 3;
          const total = released ? periodRevenue : 0n;
          const report = await s.tab.read.reportOf([BigInt(reports.length)]);
          assert.equal(await s.clear(report.total), total, `seed ${String(seed)} step ${String(step)}`);
          assert.equal(await fhevm.cleartextDb.readBool({ ebool: report.released }), released);
          assert.equal(report.auditor, currentAuditor);
          reports.push({ total, released, auditor: currentAuditor });
          periodRevenue -= total;
          payers = new Set();
        }
        if (step % 10 === 9) await check();
      }
      await check();
      assert.ok(
        reports.some((r) => r.released) && reports.some((r) => !r.released),
        'both kinds of period were closed',
      );
    });
  }

  void it('lets each party decrypt exactly what the contract comment says, and nobody else anything', async function () {
    const s = await setup([alice, bob, carol]);
    await s.tab.write.setAuditor([auditor.account.address], { account: agent.account });
    const funded = await s.logsOf(await s.deposit(alice, 500_000n));
    for (const client of [bob, carol]) await s.deposit(client, 500_000n);
    const charged = await s.logsOf(await s.charge(alice.account.address, 30_000n));
    for (const client of [bob, carol]) await s.charge(client.account.address, 20_000n);
    const paid = await s.logsOf(
      await s.tab.write.withdrawRevenue([treasury.account.address], { account: agent.account }),
    );
    const closed = await s.logsOf(await s.tab.write.closePeriod({ account: agent.account }));
    await s.charge(alice.account.address, 30_000n);
    const refunded = await s.logsOf(await s.tab.write.closeTab({ account: alice.account }));
    const emitted = (logs: Awaited<ReturnType<typeof s.logsOf>>, name: string, field: string) => {
      const log = logs.find((l) => l.eventName === name);
      assert.ok(log, `${name} was emitted`);
      return (log.args as Record<string, Hex>)[field];
    };
    const report = await s.tab.read.reportOf([0n]);
    const a = alice.account.address;

    const everyone = { agent, alice, bob, auditor, treasury, stranger };
    type Who = keyof typeof everyone;
    const handles: [string, 'u64' | 'u32' | 'bool', Hex, Who[]][] = [
      ['credit', 'u64', await s.tab.read.creditOf([a]), ['alice']],
      ['spend', 'u64', await s.tab.read.spentOf([a]), ['alice', 'agent']],
      ['last outcome', 'bool', await s.tab.read.lastChargeOk([a]), ['alice', 'agent']],
      ['unpaid revenue', 'u64', await s.tab.read.revenue(), ['agent']],
      ['lifetime revenue', 'u64', await s.tab.read.lifetimeRevenue(), ['agent']],
      ['paying clients', 'u32', await s.tab.read.periodPayers(), ['agent']],
      ['report total', 'u64', report.total, ['agent', 'auditor']],
      ['report released', 'bool', report.released, ['agent', 'auditor']],
      ['TabFunded.credited', 'u64', emitted(funded, 'TabFunded', 'credited'), ['alice']],
      ['Charged.ok', 'bool', emitted(charged, 'Charged', 'ok'), ['alice', 'agent']],
      ['RevenueWithdrawn.amount', 'u64', emitted(paid, 'RevenueWithdrawn', 'amount'), ['agent', 'treasury']],
      ['PeriodClosed.total', 'u64', emitted(closed, 'PeriodClosed', 'total'), ['agent', 'auditor']],
      ['TabClosed.refunded', 'u64', emitted(refunded, 'TabClosed', 'refunded'), ['alice']],
    ];
    for (const [name, kind, handle, readers] of handles) {
      for (const who of Object.keys(everyone) as Who[]) {
        const reader = { contractAddress: s.tab.address, userAddress: everyone[who].account.address };
        const attempt =
          kind === 'bool'
            ? fhevm.helpers.decryptBool({ ebool: handle, ...reader })
            : kind === 'u32'
              ? fhevm.helpers.decryptUint32({ euint32: handle, ...reader })
              : fhevm.helpers.decryptUint64({ euint64: handle, ...reader });
        if (readers.includes(who)) await assert.doesNotReject(attempt, `${who} reads ${name}`);
        else await assert.rejects(attempt, /not authorized to decrypt/, `${who} must not read ${name}`);
      }
    }
  });

  void it('accepts as an input only what its sender may use', async function () {
    const s = await setup([alice, bob]);
    await s.deposit(alice, 400_000n);
    await s.charge(alice.account.address, 100_000n);
    const a = alice.account.address;
    const aliceCredit = await s.tab.read.creditOf([a]);

    // No proof and no handle is an encrypted zero.
    await s.tab.write.deposit([zeroHash, '0x'], { account: alice.account });
    assert.equal(await s.clear(await s.tab.read.creditOf([a])), 300_000n);
    // A handle without a proof works only for whoever may already use it, and then moves real tokens.
    await assert.rejects(s.tab.write.deposit([aliceCredit, '0x'], { account: bob.account }));
    await s.tab.write.deposit([aliceCredit, '0x'], { account: alice.account });
    assert.equal(await s.clear(await s.tab.read.creditOf([a])), 600_000n);
    assert.equal(await s.clear(await s.cusdc.read.confidentialBalanceOf([a])), 300_000n);
    assert.equal(await s.clear(await s.tab.read.creditOf([bob.account.address])), 0n);
    // An input encrypted for one sender is worthless to another, in both directions.
    const forBob = await s.input(1n, bob);
    const forAgent = await s.input(1n, agent);
    await assert.rejects(
      s.tab.write.charge([a, forBob.externalEuint64, forBob.inputProof, zeroHash], { account: agent.account }),
    );
    await assert.rejects(
      s.tab.write.deposit([forAgent.externalEuint64, forAgent.inputProof], { account: alice.account }),
    );
    // The agent cannot charge with a client's private handle.
    await assert.rejects(s.tab.write.charge([a, aliceCredit, '0x', zeroHash], { account: agent.account }));
  });

  void it('loses revenue that is paid out to the tab itself: senders must refuse that address', async function () {
    const s = await setup([alice]);
    await s.deposit(alice, FUNDS);
    await s.charge(alice.account.address, 400_000n);
    await s.tab.write.withdrawRevenue([s.tab.address], { account: agent.account });

    assert.equal(await s.as(agent, await s.tab.read.revenue()), 0n);
    assert.equal(await s.clear(await s.cusdc.read.confidentialBalanceOf([s.tab.address])), FUNDS);
    await s.tab.write.withdrawRevenue([agent.account.address], { account: agent.account });
    await s.tab.write.closeTab({ account: alice.account });
    assert.equal(await s.clear(await s.cusdc.read.confidentialBalanceOf([agent.account.address])), 0n);
    // The client is whole; the 0.4 that was earned stays in the tab and no function can move it.
    assert.equal(await s.clear(await s.cusdc.read.confidentialBalanceOf([alice.account.address])), 600_000n);
    assert.equal(await s.clear(await s.cusdc.read.confidentialBalanceOf([s.tab.address])), 400_000n);
  });

  void it('does not mark a request id as used by a charge to the zero address', async function () {
    const s = await setup([alice]);
    await s.deposit(alice, FUNDS);
    const id = keccak256(toHex('shared id'));
    await s.charge(zeroAddress, 5n, id);
    assert.equal(await s.tab.read.chargedRequest([id]), zeroAddress);
    await s.charge(alice.account.address, 5n, id);
    assert.equal(await s.clear(await s.tab.read.creditOf([alice.account.address])), FUNDS - 5n);
    await assert.rejects(s.charge(alice.account.address, 5n, id), /RequestAlreadyCharged/);
  });
});

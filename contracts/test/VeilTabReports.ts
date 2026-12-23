import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { keccak256, parseEventLogs, toHex, zeroAddress, type Hex } from 'viem';

void describe('VeilTab reports and accounting', async function () {
  const { fhevm, viem, networkHelpers } = await network.create();
  const [agent, alice, bob, carol, dave, auditor, nextAuditor] = await viem.getWalletClients();
  const publicClient = await viem.getPublicClient();
  type Wallet = typeof alice;

  let requests = 0;

  async function setup({ minPeriod = 0n, halfTransfers = false } = {}) {
    const usdc = await viem.deployContract('MockUSDC');
    const cusdc = halfTransfers
      ? await viem.deployContract('MockHalfTransferUSDC', [usdc.address])
      : await viem.deployContract('MockConfidentialUSDC', [usdc.address]);
    const tab = await viem.deployContract('VeilTab', [cusdc.address, agent.account.address, minPeriod]);

    async function fundWallet(client: Wallet, amount: bigint) {
      const { account } = client;
      await usdc.write.mint([account.address, amount]);
      await usdc.write.approve([cusdc.address, amount], { account });
      await cusdc.write.wrap([account.address, amount], { account });
      const now = (await publicClient.getBlock()).timestamp;
      await cusdc.write.setOperator([tab.address, Number(now) + 30 * 86400], { account });
    }

    async function deposit(client: Wallet, amount: bigint) {
      const { externalEuint64, inputProof } = await fhevm.helpers.encryptUint64({
        value: amount,
        contractAddress: tab.address,
        userAddress: client.account.address,
      });
      await tab.write.deposit([externalEuint64, inputProof], { account: client.account });
    }

    async function open(client: Wallet, amount = 1_000_000n) {
      await fundWallet(client, amount);
      await deposit(client, amount);
    }

    /** Charges one call and returns every handle the transaction left behind, as an auditor could collect them. */
    async function charge(client: Wallet, price: bigint) {
      const { externalEuint64, inputProof } = await fhevm.helpers.encryptUint64({
        value: price,
        contractAddress: tab.address,
        userAddress: agent.account.address,
      });
      const id = keccak256(toHex(`request-${String(requests++)}`));
      await tab.write.charge([client.account.address, externalEuint64, inputProof, id], { account: agent.account });
      return [await tab.read.revenue(), await tab.read.lifetimeRevenue()];
    }

    const appoint = (who: Wallet) => tab.write.setAuditor([who.account.address], { account: agent.account });

    async function close() {
      await tab.write.closePeriod({ account: agent.account });
      return tab.read.reportOf([(await tab.read.reportCount()) - 1n]);
    }

    const u64 = (handle: Hex, who: Wallet) =>
      fhevm.helpers.decryptUint64({
        euint64: handle,
        contractAddress: tab.address,
        userAddress: who.account.address,
      });
    const bool = (handle: Hex, who: Wallet) =>
      fhevm.helpers.decryptBool({ ebool: handle, contractAddress: tab.address, userAddress: who.account.address });
    const payers = (who: Wallet) =>
      tab.read.periodPayers().then((handle) =>
        fhevm.helpers.decryptUint32({
          euint32: handle,
          contractAddress: tab.address,
          userAddress: who.account.address,
        }),
      );
    const credit = async (client: Wallet) => u64(await tab.read.creditOf([client.account.address]), client);
    const spent = async (client: Wallet, reader = client) =>
      u64(await tab.read.spentOf([client.account.address]), reader);

    return { usdc, cusdc, tab, fundWallet, deposit, open, charge, appoint, close, u64, bool, payers, credit, spent };
  }

  void it('gives the auditor no per-charge total, before or after the period closes', async function () {
    const s = await setup();
    for (const client of [alice, bob, carol]) await s.open(client);
    await s.appoint(auditor);

    const totals: Hex[] = [];
    for (const [client, price] of [
      [alice, 37_000n],
      [bob, 41_000n],
      [carol, 43_000n],
      [alice, 37_000n],
    ] as const)
      totals.push(...(await s.charge(client, price)));
    for (const handle of totals) await assert.rejects(s.u64(handle, auditor));

    const report = await s.close();
    assert.equal(await s.u64(report.total, auditor), 158_000n);
    assert.equal(await s.bool(report.released, auditor), true);
    for (const handle of totals) await assert.rejects(s.u64(handle, auditor));
  });

  void it('keeps every client value sealed from the auditor of a released report', async function () {
    const s = await setup();
    await s.appoint(auditor);
    for (const client of [alice, bob, carol]) {
      await s.open(client);
      await s.charge(client, 50_000n);
    }
    await s.close();
    for (const { account } of [alice, bob, carol]) {
      await assert.rejects(s.u64(await s.tab.read.creditOf([account.address]), auditor));
      await assert.rejects(s.u64(await s.tab.read.spentOf([account.address]), auditor));
      await assert.rejects(s.bool(await s.tab.read.lastChargeOk([account.address]), auditor));
    }
    await assert.rejects(s.payers(auditor));
  });

  void it('holds back a period with one or two paying clients and carries its revenue over', async function () {
    const s = await setup();
    await s.appoint(auditor);
    for (const client of [alice, bob, carol]) await s.open(client);

    await s.charge(alice, 10_000n);
    await s.charge(alice, 10_000n);
    await s.charge(bob, 20_000n);
    const held = await s.close();
    assert.equal(await s.bool(held.released, auditor), false);
    assert.equal(await s.u64(held.total, auditor), 0n);
    assert.equal(await s.payers(agent), 0);

    await s.charge(carol, 30_000n);
    const stillHeld = await s.close();
    assert.equal(await s.bool(stillHeld.released, auditor), false);
    assert.equal(await s.u64(stillHeld.total, auditor), 0n);

    for (const client of [alice, bob, carol]) await s.charge(client, 1_000n);
    const report = await s.close();
    assert.equal(await s.bool(report.released, auditor), true);
    assert.equal(await s.u64(report.total, auditor), 73_000n);
  });

  void it('does not count refused charges or zero prices as paying clients', async function () {
    const s = await setup();
    await s.appoint(auditor);
    await s.open(alice);
    await s.open(bob);
    await s.charge(alice, 10_000n);
    await s.charge(bob, 0n);
    await s.charge(carol, 10_000n);
    await s.charge(dave, 10_000n);
    assert.equal(await s.payers(agent), 1);
    const report = await s.close();
    assert.equal(await s.bool(report.released, auditor), false);
    assert.equal(await s.u64(report.total, auditor), 0n);
  });

  void it('counts a client once per period, also when its first charge was refused', async function () {
    const s = await setup();
    await s.charge(alice, 10_000n);
    assert.equal(await s.payers(agent), 0);
    await s.open(alice);
    for (let i = 0; i < 3; i++) await s.charge(alice, 10_000n);
    assert.equal(await s.payers(agent), 1);
    await s.charge(alice, 5_000_000n);
    await s.charge(alice, 10_000n);
    assert.equal(await s.payers(agent), 1);
  });

  void it('reports each period on its own, whatever is withdrawn in between', async function () {
    const s = await setup();
    await s.appoint(auditor);
    for (const client of [alice, bob, carol]) await s.open(client);
    for (const client of [alice, bob, carol]) await s.charge(client, 10_000n);
    await s.tab.write.withdrawRevenue([agent.account.address], { account: agent.account });
    await assert.rejects(s.u64(await s.tab.read.revenue(), auditor));
    const first = await s.close();
    for (const client of [alice, bob, carol]) await s.charge(client, 20_000n);
    await s.tab.write.withdrawRevenue([agent.account.address], { account: agent.account });
    const second = await s.close();

    assert.equal(await s.u64(first.total, auditor), 30_000n);
    assert.equal(await s.u64(second.total, auditor), 60_000n);
    assert.equal(await s.u64(await s.tab.read.lifetimeRevenue(), agent), 90_000n);
    assert.equal(await s.u64(await s.tab.read.revenue(), agent), 0n);
  });

  void it('refuses to pay revenue out to the auditor', async function () {
    const s = await setup();
    await s.appoint(auditor);
    await assert.rejects(
      s.tab.write.withdrawRevenue([auditor.account.address], { account: agent.account }),
      /PayoutToAuditor/,
    );
  });

  void it('gives a replaced auditor nothing new and a new auditor nothing old', async function () {
    const s = await setup();
    for (const client of [alice, bob, carol]) await s.open(client);
    await s.appoint(auditor);
    for (const client of [alice, bob, carol]) await s.charge(client, 10_000n);
    const first = await s.close();

    await s.charge(alice, 11_000n);
    await s.appoint(nextAuditor);
    for (const handle of [await s.tab.read.revenue(), await s.tab.read.lifetimeRevenue(), first.total])
      await assert.rejects(s.u64(handle, nextAuditor));
    await s.charge(bob, 12_000n);
    await s.charge(carol, 13_000n);
    const second = await s.close();

    assert.equal(second.auditor.toLowerCase(), nextAuditor.account.address.toLowerCase());
    assert.equal(await s.u64(second.total, nextAuditor), 36_000n);
    await assert.rejects(s.u64(second.total, auditor));
    await assert.rejects(s.bool(second.released, auditor));
    assert.equal(await s.u64(first.total, auditor), 30_000n);
  });

  void it('closes only for the agent, with an auditor, after the minimum period', async function () {
    const s = await setup({ minPeriod: 86_400n });
    await assert.rejects(s.tab.write.closePeriod({ account: agent.account }), /NoAuditor/);
    await s.appoint(auditor);
    await assert.rejects(s.tab.write.closePeriod({ account: auditor.account }), /NotAgent/);
    await assert.rejects(s.tab.write.closePeriod({ account: agent.account }), /PeriodTooShort/);
    await networkHelpers.time.increase(86_400);
    const report = await s.close();
    assert.equal(await s.tab.read.reportCount(), 1n);
    assert.equal(report.closedAt - report.openedAt >= 86_400n, true);
    await assert.rejects(s.tab.write.closePeriod({ account: agent.account }), /PeriodTooShort/);

    await s.tab.write.setAuditor([zeroAddress], { account: agent.account });
    await networkHelpers.time.increase(86_400);
    await assert.rejects(s.tab.write.closePeriod({ account: agent.account }), /NoAuditor/);
  });

  void it('announces a closed period with handles instead of amounts', async function () {
    const s = await setup();
    await s.appoint(auditor);
    const hash = await s.tab.write.closePeriod({ account: agent.account });
    const { logs } = await publicClient.waitForTransactionReceipt({ hash });
    const [event] = parseEventLogs({ abi: s.tab.abi, logs, eventName: 'PeriodClosed' });
    const report = await s.tab.read.reportOf([0n]);
    assert.equal(event.args.period, 0n);
    assert.equal(event.args.total, report.total);
    assert.equal(event.args.released, report.released);
  });

  void it('keeps the books of many clients apart', async function () {
    const s = await setup();
    const clients = [alice, bob, carol, dave];
    for (const [i, client] of clients.entries()) await s.open(client, 1_000_000n * BigInt(i + 1));
    for (const [i, client] of clients.entries())
      for (let n = 0; n <= i; n++) await s.charge(client, 10_000n * BigInt(i + 1));

    for (const [i, client] of clients.entries()) {
      const k = BigInt(i + 1);
      assert.equal(await s.spent(client), 10_000n * k * k);
      assert.equal(await s.spent(client, agent), 10_000n * k * k);
      assert.equal(await s.credit(client), 1_000_000n * k - 10_000n * k * k);
      assert.equal(await s.tab.read.chargeCount([client.account.address]), k);
      const other = clients[(i + 1) % clients.length];
      await assert.rejects(s.u64(await s.tab.read.creditOf([client.account.address]), other));
      await assert.rejects(s.u64(await s.tab.read.spentOf([client.account.address]), other));
    }
    assert.equal(await s.u64(await s.tab.read.revenue(), agent), 300_000n);
  });

  void it('lets a client close a tab, open it again and be charged again', async function () {
    const s = await setup();
    await s.open(alice, 100_000n);
    await s.charge(alice, 30_000n);
    await s.tab.write.closeTab({ account: alice.account });
    assert.equal(await s.credit(alice), 0n);

    await s.charge(alice, 30_000n);
    assert.equal(await s.bool(await s.tab.read.lastChargeOk([alice.account.address]), agent), false);

    await s.deposit(alice, 70_000n);
    await s.charge(alice, 30_000n);
    assert.equal(await s.credit(alice), 40_000n);
    assert.equal(await s.spent(alice), 60_000n);
    assert.equal(await s.u64(await s.tab.read.revenue(), agent), 60_000n);
  });

  void it('credits nothing when the deposit exceeds the wallet balance', async function () {
    const s = await setup();
    await s.fundWallet(alice, 100_000n);
    await s.deposit(alice, 40_000n);
    await s.deposit(alice, 500_000n);
    assert.equal(await s.credit(alice), 40_000n);
  });

  void it('credits what arrived when the token moves less than requested', async function () {
    const s = await setup({ halfTransfers: true });
    await s.fundWallet(alice, 100_000n);
    await s.deposit(alice, 80_000n);
    assert.equal(await s.credit(alice), 40_000n);
    await s.charge(alice, 50_000n);
    assert.equal(await s.bool(await s.tab.read.lastChargeOk([alice.account.address]), agent), false);
  });
});

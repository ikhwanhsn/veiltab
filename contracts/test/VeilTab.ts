import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { keccak256, toHex, type Address } from 'viem';

void describe('VeilTab', async function () {
  const { fhevm, viem } = await network.create();
  const [agent, client, auditor, stranger] = await viem.getWalletClients();
  const publicClient = await viem.getPublicClient();

  async function setup() {
    const usdc = await viem.deployContract('MockUSDC');
    const cusdc = await viem.deployContract('MockConfidentialUSDC', [usdc.address]);
    const tab = await viem.deployContract('VeilTab', [cusdc.address, agent.account.address, 0n]);

    await usdc.write.mint([client.account.address, 10_000_000n]);
    await usdc.write.approve([cusdc.address, 10_000_000n], { account: client.account });
    await cusdc.write.wrap([client.account.address, 10_000_000n], { account: client.account });
    const now = (await publicClient.getBlock()).timestamp;
    await cusdc.write.setOperator([tab.address, Number(now) + 3600], { account: client.account });
    return { usdc, cusdc, tab };
  }

  async function deposit(tab: { address: Address; write: any }, amount: bigint) {
    const enc = await fhevm.helpers.encryptUint64({
      value: amount,
      contractAddress: tab.address,
      userAddress: client.account.address,
    });
    await tab.write.deposit([enc.externalEuint64, enc.inputProof], { account: client.account });
  }

  async function charge(tab: { address: Address; write: any }, price: bigint, requestId: string) {
    const enc = await fhevm.helpers.encryptUint64({
      value: price,
      contractAddress: tab.address,
      userAddress: agent.account.address,
    });
    await tab.write.charge([client.account.address, enc.externalEuint64, enc.inputProof, keccak256(toHex(requestId))], {
      account: agent.account,
    });
  }

  const u64 = (handle: `0x${string}`, contractAddress: Address, userAddress: Address) =>
    fhevm.helpers.decryptUint64({ euint64: handle, contractAddress, userAddress });
  const bool = (handle: `0x${string}`, contractAddress: Address, userAddress: Address) =>
    fhevm.helpers.decryptBool({ ebool: handle, contractAddress, userAddress });

  void it('credits an encrypted deposit to the client tab', async function () {
    const { tab, cusdc } = await setup();
    await deposit(tab, 2_000_000n);

    assert.equal(
      await u64(await tab.read.creditOf([client.account.address]), tab.address, client.account.address),
      2_000_000n,
    );
    assert.equal(
      await u64(
        await cusdc.read.confidentialBalanceOf([client.account.address]),
        cusdc.address,
        client.account.address,
      ),
      8_000_000n,
    );
  });

  void it('charges an encrypted price and accrues encrypted revenue', async function () {
    const { tab } = await setup();
    await deposit(tab, 1_000_000n);
    await charge(tab, 250_000n, 'call-1');
    await charge(tab, 300_000n, 'call-2');

    const c = client.account.address;
    const a = agent.account.address;
    assert.equal(await bool(await tab.read.lastChargeOk([c]), tab.address, a), true);
    assert.equal(await u64(await tab.read.creditOf([c]), tab.address, c), 450_000n);
    assert.equal(await u64(await tab.read.spentOf([c]), tab.address, c), 550_000n);
    assert.equal(await u64(await tab.read.spentOf([c]), tab.address, a), 550_000n);
    assert.equal(await u64(await tab.read.revenue(), tab.address, a), 550_000n);
    assert.equal(await tab.read.chargeCount([c]), 2n);
  });

  void it('refuses a charge the tab cannot cover without deducting anything', async function () {
    const { tab } = await setup();
    await deposit(tab, 100_000n);
    await charge(tab, 250_000n, 'too-expensive');

    const c = client.account.address;
    assert.equal(await bool(await tab.read.lastChargeOk([c]), tab.address, agent.account.address), false);
    assert.equal(await bool(await tab.read.lastChargeOk([c]), tab.address, c), false);
    assert.equal(await u64(await tab.read.creditOf([c]), tab.address, c), 100_000n);
    assert.equal(await u64(await tab.read.revenue(), tab.address, agent.account.address), 0n);
  });

  void it('rejects replayed request ids and charges from anyone but the agent', async function () {
    const { tab } = await setup();
    await deposit(tab, 1_000_000n);
    await charge(tab, 1n, 'once');
    await assert.rejects(charge(tab, 1n, 'once'), /RequestAlreadyCharged/);

    const enc = await fhevm.helpers.encryptUint64({
      value: 1n,
      contractAddress: tab.address,
      userAddress: stranger.account.address,
    });
    await assert.rejects(
      tab.write.charge([client.account.address, enc.externalEuint64, enc.inputProof, keccak256(toHex('x'))], {
        account: stranger.account,
      }),
      /NotAgent/,
    );
  });

  void it('pays revenue to the agent and refunds the rest to the client', async function () {
    const { tab, cusdc } = await setup();
    await deposit(tab, 1_000_000n);
    await charge(tab, 400_000n, 'work');

    await tab.write.withdrawRevenue([agent.account.address], { account: agent.account });
    assert.equal(
      await u64(await cusdc.read.confidentialBalanceOf([agent.account.address]), cusdc.address, agent.account.address),
      400_000n,
    );
    assert.equal(await u64(await tab.read.revenue(), tab.address, agent.account.address), 0n);
    assert.equal(await u64(await tab.read.lifetimeRevenue(), tab.address, agent.account.address), 400_000n);

    await tab.write.closeTab({ account: client.account });
    assert.equal(await u64(await tab.read.creditOf([client.account.address]), tab.address, client.account.address), 0n);
    assert.equal(
      await u64(
        await cusdc.read.confidentialBalanceOf([client.account.address]),
        cusdc.address,
        client.account.address,
      ),
      9_600_000n,
    );
  });

  void it('does not let an appointed auditor read running revenue or client balances', async function () {
    const { tab } = await setup();
    await deposit(tab, 1_000_000n);
    await charge(tab, 123_000n, 'audited');
    await tab.write.setAuditor([auditor.account.address], { account: agent.account });

    await assert.rejects(u64(await tab.read.lifetimeRevenue(), tab.address, auditor.account.address));
    await assert.rejects(u64(await tab.read.revenue(), tab.address, auditor.account.address));
    await assert.rejects(u64(await tab.read.creditOf([client.account.address]), tab.address, auditor.account.address));
    await assert.rejects(u64(await tab.read.revenue(), tab.address, stranger.account.address));
  });
});

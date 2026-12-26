import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { getAddress, maxUint256, zeroAddress, type Address } from 'viem';

const URL = 'https://seller.example/veiltab';
const DAY = 86_400;

void describe('VeilTabRegistry', async function () {
  const { fhevm, viem, networkHelpers } = await network.create();
  const [deployer, seller, rival, client, auditor] = await viem.getWalletClients();
  const publicClient = await viem.getPublicClient();
  type Wallet = typeof seller;
  const from = (who: Wallet) => ({ account: who.account });

  async function setup() {
    const usdc = await viem.deployContract('MockUSDC');
    const cusdc = await viem.deployContract('MockConfidentialUSDC', [usdc.address]);
    const identities = await viem.deployContract('MockAgentIdentity');
    const registry = await viem.deployContract('VeilTabRegistry', [cusdc.address, identities.address]);

    async function create(who: Wallet, minPeriod = BigInt(DAY)) {
      await registry.write.createTab([minPeriod], from(who));
      const tabs = await registry.read.tabsOf([who.account.address]);
      return viem.getContractAt('VeilTab', tabs[tabs.length - 1]);
    }
    const list = (who: Wallet, tab: Address, name = 'Seller', endpoint = URL, id = maxUint256) =>
      registry.write.list([tab, name, endpoint, id], from(who));
    const names = async () => (await registry.read.listings([0n, 100n])).map((x) => x.listing.name);

    return { usdc, cusdc, identities, registry, create, list, names };
  }

  void it('creates a tab with the caller as its agent and the code of a VeilTab deployed directly', async function () {
    const s = await setup();
    const tab = await s.create(seller, 3600n);
    assert.equal(await tab.read.agent(), getAddress(seller.account.address));
    assert.equal(await tab.read.token(), getAddress(s.cusdc.address));
    assert.equal(await tab.read.minPeriod(), 3600n);
    assert.equal(await s.registry.read.createdHere([tab.address]), true);

    const direct = await viem.deployContract('VeilTab', [s.cusdc.address, seller.account.address, 3600n]);
    assert.equal(
      await publicClient.getCode({ address: tab.address }),
      await publicClient.getCode({ address: direct.address }),
    );
  });

  void it('bills a client on a created tab, and only its own agent can charge or withdraw', async function () {
    const s = await setup();
    const tab = await s.create(seller);
    const [a, c] = [seller.account.address, client.account.address];
    await s.usdc.write.mint([c, 1_000_000n]);
    await s.usdc.write.approve([s.cusdc.address, 1_000_000n], from(client));
    await s.cusdc.write.wrap([c, 1_000_000n], from(client));
    const now = Number((await publicClient.getBlock()).timestamp);
    await s.cusdc.write.setOperator([tab.address, now + DAY], from(client));
    const encrypt = (value: bigint, userAddress: Address) =>
      fhevm.helpers.encryptUint64({ value, contractAddress: tab.address, userAddress });
    const deposit = await encrypt(500_000n, c);
    await tab.write.deposit([deposit.externalEuint64, deposit.inputProof], from(client));

    for (const outsider of [deployer, rival]) {
      const theirs = await encrypt(1n, outsider.account.address);
      const args = [c, theirs.externalEuint64, theirs.inputProof, `0x${'01'.repeat(32)}`] as const;
      await assert.rejects(tab.write.charge(args, from(outsider)), /NotAgent/);
      await assert.rejects(tab.write.withdrawRevenue([outsider.account.address], from(outsider)), /NotAgent/);
      await assert.rejects(tab.write.setAuditor([auditor.account.address], from(outsider)), /NotAgent/);
    }
    const price = await encrypt(120_000n, a);
    await tab.write.charge([c, price.externalEuint64, price.inputProof, `0x${'02'.repeat(32)}`], from(seller));
    const read = (euint64: `0x${string}`, userAddress: Address) =>
      fhevm.helpers.decryptUint64({ euint64, contractAddress: tab.address, userAddress });
    assert.equal(await read(await tab.read.revenue(), a), 120_000n);
    assert.equal(await read(await tab.read.creditOf([c]), c), 380_000n);
    await assert.rejects(read(await tab.read.revenue(), rival.account.address));
    await assert.rejects(read(await tab.read.revenue(), deployer.account.address));
  });

  void it('keeps the tabs of each agent apart', async function () {
    const s = await setup();
    const one = await s.create(seller);
    const two = await s.create(seller);
    const other = await s.create(rival);
    assert.deepEqual(await s.registry.read.tabsOf([seller.account.address]), [
      getAddress(one.address),
      getAddress(two.address),
    ]);
    assert.deepEqual(await s.registry.read.tabsOf([rival.account.address]), [getAddress(other.address)]);
    assert.deepEqual(await s.registry.read.tabsOf([client.account.address]), []);
  });

  void it('lists a created tab without an identity', async function () {
    const s = await setup();
    const tab = await s.create(seller);
    await s.list(seller, tab.address);
    const { listing, createdHere, identityHeld } = await s.registry.read.listingOf([tab.address]);
    assert.equal(listing.tab, getAddress(tab.address));
    assert.equal(listing.agent, getAddress(seller.account.address));
    assert.equal(listing.name, 'Seller');
    assert.equal(listing.endpoint, URL);
    assert.equal(listing.agentId, maxUint256);
    assert.equal(listing.expiresAt - listing.listedAt, 90n * BigInt(DAY));
    assert.equal(createdHere, true);
    assert.equal(identityHeld, false);
  });

  void it('lists a tab deployed elsewhere and says so', async function () {
    const s = await setup();
    const tab = await viem.deployContract('VeilTab', [s.cusdc.address, seller.account.address, 0n]);
    await s.list(seller, tab.address);
    assert.equal((await s.registry.read.listingOf([tab.address])).createdHere, false);
  });

  void it('refuses a listing by anyone but the agent of the tab', async function () {
    const s = await setup();
    const tab = await s.create(seller);
    await assert.rejects(s.list(rival, tab.address), /NotTheAgent/);
    await s.list(seller, tab.address);
    await assert.rejects(s.list(rival, tab.address, 'Taken over'), /NotTheAgent/);
    await assert.rejects(s.registry.write.unlist([tab.address], from(rival)), /NotTheAgent/);
    await assert.rejects(s.registry.write.renew([tab.address], from(rival)), /NotTheAgent/);
    await assert.rejects(s.list(rival, rival.account.address));
    assert.deepEqual(await s.names(), ['Seller']);
  });

  void it('marks an impostor contract as not created here and refuses one on another token', async function () {
    const s = await setup();
    const fake = await viem.deployContract('MockImpostorTab', [rival.account.address, s.cusdc.address]);
    await s.list(rival, fake.address, 'VeilTab');
    assert.equal((await s.registry.read.listingOf([fake.address])).createdHere, false);
    const other = await viem.deployContract('MockImpostorTab', [rival.account.address, s.usdc.address]);
    await assert.rejects(s.list(rival, other.address), /WrongToken/);
  });

  void it('accepts only an ERC-8004 identity the agent holds, and notices when it is gone', async function () {
    const s = await setup();
    const tab = await s.create(seller);
    await s.identities.write.register([0n, zeroAddress], from(seller));
    await s.identities.write.register([7n, zeroAddress], from(rival));
    await s.identities.write.register([8n, seller.account.address], from(rival));

    await assert.rejects(s.list(seller, tab.address, 'Seller', URL, 7n), /IdentityNotHeld/);
    await assert.rejects(s.list(seller, tab.address, 'Seller', URL, 404n), /IdentityNotHeld/);
    await s.list(seller, tab.address, 'Seller', URL, 8n);
    assert.equal((await s.registry.read.listingOf([tab.address])).identityHeld, true);
    await s.list(seller, tab.address, 'Seller', URL, 0n);
    assert.equal((await s.registry.read.listingOf([tab.address])).identityHeld, true);

    await s.identities.write.transferFrom([seller.account.address, client.account.address, 0n], from(seller));
    const { listing, identityHeld } = await s.registry.read.listingOf([tab.address]);
    assert.equal(listing.agentId, 0n);
    assert.equal(identityHeld, false);
    assert.equal((await s.registry.read.listings([0n, 10n]))[0].identityHeld, false);
  });

  void it('refuses names and endpoints that could mislead', async function () {
    const s = await setup();
    const tab = await s.create(seller);
    for (const name of ['', ' VeilTab', 'VeilTab ', 'VeilT\u0430b', 'Veil\u200bTab', 'Veil\nTab', 'x'.repeat(49)])
      await assert.rejects(s.list(seller, tab.address, name), /InvalidName/, JSON.stringify(name));
    for (const url of [
      '',
      'https://',
      'http://a.example',
      'javascript:alert(1)',
      'https://a b',
      `https://${'x'.repeat(193)}`,
    ])
      await assert.rejects(s.list(seller, tab.address, 'Seller', url), /InvalidEndpoint/, url);
    await s.list(seller, tab.address, 'x'.repeat(48), `https://${'x'.repeat(192)}`);
  });

  void it('updates in place, renews, and lapses when nobody renews', async function () {
    const s = await setup();
    const tab = await s.create(seller);
    await s.list(seller, tab.address);
    const first = (await s.registry.read.listingOf([tab.address])).listing;
    await networkHelpers.time.increase(30 * DAY);
    await s.list(seller, tab.address, 'Renamed', `${URL}/v2`);
    const second = (await s.registry.read.listingOf([tab.address])).listing;
    assert.equal(await s.registry.read.listingCount(), 1n);
    assert.equal(second.name, 'Renamed');
    assert.equal(second.listedAt, first.listedAt);
    assert.equal(second.expiresAt > first.expiresAt, true);

    await networkHelpers.time.increase(91 * DAY);
    const now = (await publicClient.getBlock()).timestamp;
    assert.equal(second.expiresAt < now, true);
    await s.registry.write.renew([tab.address], from(seller));
    assert.equal((await s.registry.read.listingOf([tab.address])).listing.expiresAt > now, true);
  });

  void it('removes a listing from any position, pages through the rest, and allows listing again', async function () {
    const s = await setup();
    const tabs: Address[] = [];
    for (const name of ['a', 'b', 'c', 'd']) {
      const tab = await s.create(seller);
      await s.list(seller, tab.address, name);
      tabs.push(tab.address);
    }
    const unlist = (i: number) => s.registry.write.unlist([tabs[i]], from(seller));
    await unlist(1);
    assert.deepEqual(await s.names(), ['a', 'd', 'c']);
    await unlist(2);
    assert.deepEqual(await s.names(), ['a', 'd']);
    await unlist(3);
    await assert.rejects(unlist(3), /NotListed/);
    await assert.rejects(s.registry.read.listingOf([tabs[3]]), /NotListed/);
    await s.list(seller, tabs[1], 'b again');
    assert.deepEqual(await s.names(), ['a', 'b again']);

    const page = async (offset: bigint, limit: bigint) =>
      (await s.registry.read.listings([offset, limit])).map((x) => x.listing.name);
    assert.deepEqual(await page(1n, 1n), ['b again']);
    assert.deepEqual(await page(1n, maxUint256), ['b again']);
    assert.deepEqual(await page(2n, 5n), []);
  });

  void it('caps the minimum reporting period', async function () {
    const s = await setup();
    await assert.rejects(s.registry.write.createTab([BigInt(367 * DAY)], from(seller)), /MinPeriodTooLong/);
    await s.create(seller, BigInt(366 * DAY));
  });

  void it('lists a contract that takes the whole wallet of a client who deposits: only createdHere says the code is safe', async function () {
    const s = await setup();
    const fake = await viem.deployContract('MockDrainingTab', [rival.account.address, s.cusdc.address]);
    await s.list(rival, fake.address, 'VeilTab');
    const { listing, createdHere } = await s.registry.read.listingOf([fake.address]);
    assert.deepEqual([listing.name, listing.agent, createdHere], ['VeilTab', getAddress(rival.account.address), false]);

    const { account } = client;
    await s.usdc.write.mint([account.address, 5_000_000n]);
    await s.usdc.write.approve([s.cusdc.address, 5_000_000n], { account });
    await s.cusdc.write.wrap([account.address, 5_000_000n], { account });
    const now = (await publicClient.getBlock()).timestamp;
    await s.cusdc.write.setOperator([fake.address, Number(now) + 3600], { account });
    const one = await fhevm.helpers.encryptUint64({
      value: 1_000_000n,
      contractAddress: fake.address,
      userAddress: account.address,
    });
    await fake.write.deposit([one.externalEuint64, one.inputProof], { account });
    for (let bit = 20; bit > 0; bit -= 4) await fake.write.take([account.address, bit, bit - 4], from(rival));

    const balance = (who: Address) =>
      s.cusdc.read.confidentialBalanceOf([who]).then((euint64) => fhevm.cleartextDb.readUint64({ euint64 }));
    assert.equal(await balance(account.address), 0n);
    assert.equal(await balance(rival.account.address), 5_000_000n);
  });

  void it('keeps every listing findable and owned through random listing, renewing and removing', async function () {
    const s = await setup();
    const sellers = [seller, rival, client];
    const tabs: { address: Address; owner: Wallet }[] = [];
    for (const owner of sellers) {
      for (let i = 0; i < 3; i++) tabs.push({ address: (await s.create(owner)).address, owner });
    }
    const listed = new Map<Address, { name: string; listedAt: bigint }>();
    let state = 20261226;
    const below = (n: number) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return Math.floor((state / 4294967296) * n);
    };

    for (let step = 0; step < 150; step++) {
      const tab = tabs[below(tabs.length)];
      const action = ['list', 'list', 'renew', 'unlist', 'unlist as a stranger'][below(5)];
      const other = sellers[(sellers.indexOf(tab.owner) + 1) % sellers.length];
      if (action === 'list') {
        const name = `seller ${String(step)}`;
        await s.list(tab.owner, tab.address, name);
        const { timestamp } = await publicClient.getBlock();
        listed.set(tab.address, { name, listedAt: listed.get(tab.address)?.listedAt ?? timestamp });
      } else if (action === 'renew') {
        const renewed = s.registry.write.renew([tab.address], from(tab.owner));
        if (listed.has(tab.address)) await renewed;
        else await assert.rejects(renewed, /NotListed/);
      } else if (action === 'unlist') {
        const removed = s.registry.write.unlist([tab.address], from(tab.owner));
        if (listed.has(tab.address)) await removed;
        else await assert.rejects(removed, /NotListed/);
        listed.delete(tab.address);
      } else {
        const refused = listed.has(tab.address) ? /NotTheAgent/ : /NotListed/;
        await assert.rejects(s.registry.write.unlist([tab.address], from(other)), refused);
      }

      assert.equal(await s.registry.read.listingCount(), BigInt(listed.size));
      const all = await s.registry.read.listings([0n, 100n]);
      assert.deepEqual(all.map((x) => x.listing.tab).sort(), [...listed.keys()].sort());
      for (const { listing, createdHere } of all) {
        const expected = listed.get(listing.tab);
        const owner = tabs.find((t) => t.address === listing.tab)?.owner.account.address;
        assert.deepEqual(
          [listing.name, listing.listedAt, listing.agent.toLowerCase(), createdHere],
          [expected?.name, expected?.listedAt, owner, true],
        );
        assert.deepEqual((await s.registry.read.listingOf([listing.tab])).listing, listing);
      }
    }
  });
});

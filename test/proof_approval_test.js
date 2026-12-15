const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const { deploy, CHAIN_ID, GENESIS_BLOCK, IS_MASTER_CHAIN, MAX_PROOF_COMMITMENT } = require("./utils");

if (!IS_MASTER_CHAIN) return;

const types = {
    ProofApproval: [
        { name: "zkChainId", type: "uint8" },
        { name: "firstBlock", type: "uint32" },
        { name: "lastBlock", type: "uint32" },
        { name: "parentHash", type: "bytes32" },
        { name: "blocksHash", type: "bytes32" },
        { name: "proofHash", type: "bytes32" },
        { name: "submitter", type: "address" },
        { name: "epoch", type: "uint64" },
        { name: "nonce", type: "uint64" },
        { name: "deadline", type: "uint64" },
    ],
};

async function committed() {
    const { zkLink, periphery, verifier, governor, validator, alice, bob } = await deploy();
    const admin = periphery.connect(governor);
    const publisher = periphery.connect(validator);
    await verifier.setVerifyResult(true);
    await admin.setProofApprover(alice.address);
    const next = {
        blockNumber: 1, newStateHash: ethers.id("state"), timestamp: 1,
        publicData: ethers.hexlify(new Uint8Array(23)), onchainOperations: [],
    };
    const block = await zkLink.testCommitOneBlock(GENESIS_BLOCK, next);
    const asTuple = (value) => Array.isArray(value) ? Array.from(value, asTuple) : value;
    const blocks = [asTuple(block)];
    const commit = () => zkLink.connect(validator).commitBlocks(GENESIS_BLOCK, [next]);
    await commit();

    const proof = [[1], [2], [BigInt(block.commitment) & BigInt(MAX_PROOF_COMMITMENT)], [0], Array(16).fill(0)];
    const proofType = publisher.interface.getFunction("proveBlocks").inputs[1];
    const hash = (type, value) => ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode([type], [value]));
    const domain = {
        name: "ApeX Proof Approval", version: "1",
        chainId: (await ethers.provider.getNetwork()).chainId, verifyingContract: zkLink.target,
    };
    const value = {
        zkChainId: CHAIN_ID, firstBlock: 1, lastBlock: 1,
        parentHash: await zkLink.storedBlockHashes(0),
        blocksHash: hash("bytes32[]", [await zkLink.storedBlockHashes(1)]),
        proofHash: hash(proofType, proof), submitter: validator.address,
        epoch: 1, nonce: 0, deadline: (await time.latest()) + 900,
    };
    const digest = ethers.TypedDataEncoder.hash(domain, types, value);
    const signature = await alice.signTypedData(domain, types, value);
    const sig = ethers.solidityPacked(["uint64", "bytes"], [value.deadline, signature]);
    const prove = () => publisher.proveBlocks(blocks, proof, sig);
    return { admin, publisher, zkLink, verifier, validator, alice, bob, blocks, proof, sig, digest, value, commit, prove };
}

describe("Independent proof approval", function () {
    it("checks the proxy-bound digest and consumes each approval once", async function () {
        const { publisher, zkLink, validator, alice, digest, prove } = await loadFixture(committed);
        await expect(prove()).to.emit(publisher, "ProofApproved").withArgs(digest, alice.address, validator.address, 1, 0);
        expect(await zkLink.totalBlocksProven()).to.equal(1);
        expect(await publisher.approvalNonce()).to.equal(1);
        await expect(prove()).to.be.revertedWith("order");
    });

    it("requires a validator and a signature, including for the legacy selector", async function () {
        const { publisher, zkLink, validator, bob, blocks, proof, sig } = await loadFixture(committed);
        await expect(publisher.connect(bob).proveBlocks(blocks, proof, sig)).to.be.revertedWith("4");
        await expect(publisher.proveBlocks(blocks, proof, "0x")).to.be.revertedWith("sigLength");
        const params = publisher.interface.getFunction("proveBlocks").inputs.slice(0, 2);
        const data = ethers.concat(["0x70a1f6ba", ethers.AbiCoder.defaultAbiCoder().encode(params, [blocks, proof])]);
        await expect(validator.sendTransaction({ to: zkLink.target, data })).to.be.reverted;
    });

    it("rejects a substituted proof, a different validator and an expired approval", async function () {
        const { admin, publisher, bob, blocks, proof, sig, value, prove } = await loadFixture(committed);
        const modified = [...proof];
        modified[1] = [3];
        await expect(publisher.proveBlocks(blocks, modified, sig)).to.be.revertedWith("signature");
        await admin.setValidator(bob.address, true);
        await expect(publisher.connect(bob).proveBlocks(blocks, proof, sig)).to.be.revertedWith("signature");
        await time.increaseTo(value.deadline);
        await expect(prove()).to.be.revertedWith("deadline");
    });

    it("invalidates approvals on pause, rotation and an identical recommit", async function () {
        const { admin, publisher, validator, alice, blocks, commit, prove } = await loadFixture(committed);
        await expect(admin.setProofApprover(validator.address)).to.be.revertedWith("role");
        await publisher.revertBlocks(blocks);
        await commit();
        expect(await publisher.approvalEpoch()).to.equal(2);
        await expect(prove()).to.be.revertedWith("signature");
        await admin.setProofApprover(ethers.ZeroAddress);
        await expect(prove()).to.be.revertedWith("approver");
        await admin.setProofApprover(alice.address);
        expect(await publisher.approvalEpoch()).to.equal(4);
        await expect(prove()).to.be.revertedWith("signature");
    });

    it("rolls back the approval when the verifier rejects the proof", async function () {
        const { publisher, zkLink, verifier, prove } = await loadFixture(committed);
        await verifier.setVerifyResult(false);
        await expect(prove()).to.be.revertedWith("x3");
        expect(await publisher.approvalNonce()).to.equal(0);
        expect(await zkLink.totalBlocksProven()).to.equal(0);
        await verifier.setVerifyResult(true);
        await expect(prove()).to.emit(publisher, "BlockProven").withArgs(1);
    });
});

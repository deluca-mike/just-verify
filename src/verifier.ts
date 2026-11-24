import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getAddress, isAddress } from 'viem';
import { compareCreationBytecode, compareRuntimeBytecode, extractLinkedLibraryAddresses, flattenLinkReferences, hasUnlinkedLibraryPlaceholders } from './bytecode.ts';
import { splitTrailingCborAuxdata } from './cbor.ts';
import { loadFoundryConfig, resolveCompilerSettings } from './config.ts';
import { extractPragmaSolcVersion, resolveContractTarget } from './contract.ts';
import { decodeConstructorArgs, extractImmutables } from './decode.ts';
import { getGitProvenance } from './git.ts';
import { createViemRpcClient, findDeploymentTransaction, isEmptyCode, KNOWN_CHAINS, type RpcClient } from './rpc.ts';
import { compileContract, type CompileContractParams } from './solc.ts';
import type {
    BytecodeCheckResult,
    CompiledContractOutput,
    ExtractedImmutable,
    UnlinkedLibraryInfo,
    VerificationResult,
    VerificationVerdict,
    VerifiedLinkedLibrary,
    VerifyOptions,
} from './types.ts';

export interface VerifyDependencies {
    rpcClient?: RpcClient;
    compiler?: (params: CompileContractParams) => Promise<CompiledContractOutput>;
}

function dedupeUnlinkedLibraries(creationRefs: UnlinkedLibraryInfo[], deployedRefs: UnlinkedLibraryInfo[]): UnlinkedLibraryInfo[] {
    const byKey = new Map<string, UnlinkedLibraryInfo>();
    for (const item of [...creationRefs, ...deployedRefs]) {
        const key = `${item.file}:${item.name}`;
        const existing = byKey.get(key);
        if (!existing) {
            byKey.set(key, { ...item, offsets: [...item.offsets] });
        } else {
            existing.offsets.push(...item.offsets);
        }
    }
    return Array.from(byKey.values());
}

export async function verifyContract(options: VerifyOptions, deps: VerifyDependencies = {}): Promise<VerificationResult> {
    if (!isAddress(options.address)) {
        throw new Error(`Invalid Ethereum address: "${options.address}"`);
    }

    const address = getAddress(options.address);
    const cwd = resolve(options.cwd ?? process.cwd());
    const strict = Boolean(options.strict);

    const foundry = loadFoundryConfig(cwd, options.profile);
    const contractTarget = resolveContractTarget(cwd, options.contract, foundry.profile.src);
    const sourceContent = readFileSync(contractTarget.absolutePath, 'utf8');
    const pragmaSolcVersion = extractPragmaSolcVersion(sourceContent);

    const client = deps.rpcClient ?? createViemRpcClient(options.rpcUrl);
    const compilerFn = deps.compiler ?? compileContract;

    const [chainId, latestBlock] = await Promise.all([client.getChainId(), client.getBlockNumber()]);

    const onChainRuntimeHex = await client.getCode(address, latestBlock);
    if (isEmptyCode(onChainRuntimeHex)) {
        throw new Error(`No contract bytecode found at ${address} at latest block ${latestBlock} (chainId ${chainId}).`);
    }

    const onChainRuntimeSplit = splitTrailingCborAuxdata(onChainRuntimeHex);
    const compiler = resolveCompilerSettings({
        cwd,
        options,
        onChainCbor: onChainRuntimeSplit.cbor,
        hasOnChainCode: true,
        pragmaSolcVersion,
        foundryConfig: foundry,
    });

    let [compiled, deployment] = await Promise.all([
        compilerFn({
            cwd,
            sourcePath: contractTarget.sourcePath,
            contractName: contractTarget.contractName,
            settings: compiler,
        }),
        findDeploymentTransaction(client, {
            address,
            minBlock: options.minBlock,
            withinDays: options.withinDays,
            txHash: options.txHash,
            chainId,
            latestBlock,
        }),
    ]);

    const git = getGitProvenance(cwd, contractTarget.sourcePath);

    const warnings: string[] = [];
    const verifiedItems: string[] = [];
    const unverifiedItems: string[] = [];

    // Auto-detect unlinked library addresses from on-chain bytecode (and tx.input for constructor-only
    // libraries), then recompile once with the discovered library addresses linked.
    const consistencyByLibKey = new Map<string, boolean>();
    for (const lib of compiler.libraries) {
        consistencyByLibKey.set(`${lib.file}:${lib.name}`, true);
    }

    let unlinkedLibraries = dedupeUnlinkedLibraries(flattenLinkReferences(compiled.creationLinkReferences), flattenLinkReferences(compiled.deployedLinkReferences));

    if (unlinkedLibraries.length > 0) {
        const autoExtract = extractLinkedLibraryAddresses(
            compiled.creationLinkReferences,
            compiled.deployedLinkReferences,
            onChainRuntimeHex,
            deployment.found ? deployment.txInput : undefined
        );

        if (autoExtract.extracted.length > 0 && autoExtract.unresolved.length === 0) {
            for (const lib of autoExtract.extracted) {
                compiler.libraries.push({
                    file: lib.file,
                    name: lib.name,
                    address: lib.address,
                    source: 'auto-detected',
                });
                consistencyByLibKey.set(`${lib.file}:${lib.name}`, lib.consistentAcrossReferences);
                if (!lib.consistentAcrossReferences) {
                    warnings.push(`Auto-detected library ${lib.file}:${lib.name} had differing addresses across its ${lib.occurrences} on-chain bytecode occurrences.`);
                }
            }

            // Recompile with all auto-detected libraries linked so creation, runtime, and CBOR metadata match
            compiled = await compilerFn({
                cwd,
                sourcePath: contractTarget.sourcePath,
                contractName: contractTarget.contractName,
                settings: compiler,
            });

            unlinkedLibraries = dedupeUnlinkedLibraries(flattenLinkReferences(compiled.creationLinkReferences), flattenLinkReferences(compiled.deployedLinkReferences));
        }
    }

    const hasPlaceholders = unlinkedLibraries.length > 0 || hasUnlinkedLibraryPlaceholders(compiled.creationBytecode) || hasUnlinkedLibraryPlaceholders(compiled.deployedBytecode);

    if (hasPlaceholders) {
        const libSuggestions = unlinkedLibraries.map((l) => `--libraries ${l.file}:${l.name}:<0xAddress>`).join(' ');
        const reason =
            unlinkedLibraries.length > 0
                ? `Contract requires linked libraries that could not be auto-detected from on-chain bytecode: ${unlinkedLibraries.map((l) => `${l.file}:${l.name}`).join(', ')}. Re-run with ${libSuggestions}`
                : 'Compiled bytecode contains unlinked library placeholders. Re-run with --libraries <path/to/File.sol:LibraryName:0xAddress>.';

        warnings.push(reason);
        unverifiedItems.push(`Bytecode comparison blocked by unlinked libraries (${unlinkedLibraries.length})`);

        const unavailableCheck: BytecodeCheckResult = {
            verified: false,
            matchType: 'mismatch',
            codeMatches: false,
            metadataMatches: false,
            localByteLength: 0,
            onChainByteLength: (onChainRuntimeHex.length - 2) / 2,
            reason,
        };

        return {
            verdict: 'MISMATCH',
            passed: false,
            strict,
            chainId,
            chainName: KNOWN_CHAINS[chainId],
            address,
            contract: {
                sourcePath: contractTarget.sourcePath,
                contractName: contractTarget.contractName,
            },
            deployment,
            creation: unavailableCheck,
            runtime: unavailableCheck,
            constructorArgs: { available: false },
            immutables: [],
            linkedLibraries: [],
            unlinkedLibraries,
            compiler,
            git,
            verifiedItems,
            unverifiedItems,
            warnings,
            verifiedAtIso: new Date().toISOString(),
        };
    }

    // Compare runtime bytecode (also handles standalone Solidity library PUSH20 self-address guard)
    const runtime = compareRuntimeBytecode(compiled.deployedBytecode, onChainRuntimeHex, compiled.immutableReferences, address);

    // Verify every linked library's deployed runtime bytecode on-chain in parallel so a malicious
    // or mismatched linked library can never silently pass verification!
    const linkedLibraries: VerifiedLinkedLibrary[] = await Promise.all(
        compiler.libraries.map(async (lib): Promise<VerifiedLinkedLibrary> => {
            const source = lib.source ?? 'flag';
            const consistent = consistencyByLibKey.get(`${lib.file}:${lib.name}`) ?? true;
            const artifact = compiled.allContracts?.[lib.file]?.[lib.name];

            const libOnChainCode = await client.getCode(lib.address, latestBlock);
            if (isEmptyCode(libOnChainCode)) {
                return {
                    file: lib.file,
                    name: lib.name,
                    address: lib.address,
                    source,
                    verified: false,
                    matchType: 'mismatch',
                    consistentAcrossReferences: consistent,
                    reason: `No deployed bytecode found on-chain at linked library address ${lib.address}.`,
                };
            }

            if (!artifact) {
                return {
                    file: lib.file,
                    name: lib.name,
                    address: lib.address,
                    source,
                    verified: false,
                    matchType: 'unavailable',
                    consistentAcrossReferences: consistent,
                    reason: `Compiled artifact for ${lib.file}:${lib.name} was not in solc output.`,
                };
            }

            if (hasUnlinkedLibraryPlaceholders(artifact.deployedBytecode)) {
                return {
                    file: lib.file,
                    name: lib.name,
                    address: lib.address,
                    source,
                    verified: false,
                    matchType: 'unavailable',
                    consistentAcrossReferences: consistent,
                    reason: `Linked library ${lib.file}:${lib.name} itself contains unlinked library references.`,
                };
            }

            const libCheck = compareRuntimeBytecode(artifact.deployedBytecode, libOnChainCode, artifact.immutableReferences, lib.address);

            return {
                file: lib.file,
                name: lib.name,
                address: lib.address,
                source,
                verified: libCheck.verified,
                matchType: libCheck.matchType,
                consistentAcrossReferences: consistent,
                reason: libCheck.verified ? undefined : `On-chain runtime bytecode at ${lib.address} did NOT match local ${lib.file}:${lib.name}.`,
            };
        })
    );

    let immutables: ExtractedImmutable[] = [];
    if (runtime.verified) {
        immutables = extractImmutables(onChainRuntimeHex, compiled.immutableReferences, compiled.asts);
        for (const imm of immutables) {
            if (!imm.consistentAcrossReferences) {
                warnings.push(`Immutable "${imm.name}" (${imm.type}) has differing bytes across its ${imm.offsets.length} bytecode occurrences.`);
            }
        }
    }

    // Compare creation bytecode (when EOA CREATE1 deploy tx is available)
    let creation: BytecodeCheckResult;
    let constructorArgsHex: `0x${string}` | undefined;

    if (deployment.found && deployment.txInput) {
        const creationComparison = compareCreationBytecode(compiled.creationBytecode, deployment.txInput);
        creation = creationComparison.check;
        constructorArgsHex = creationComparison.constructorArgsHex;
    } else {
        creation = {
            verified: false,
            matchType: 'unavailable',
            codeMatches: false,
            metadataMatches: false,
            localByteLength: (compiled.creationBytecode.length - 2) / 2,
            onChainByteLength: 0,
            reason: deployment.reason ?? 'Deployment transaction input unavailable.',
        };
    }

    const constructorArgs = decodeConstructorArgs(compiled.abi, constructorArgsHex, options.constructorArgs);

    if (constructorArgs.decodeWarning) {
        warnings.push(constructorArgs.decodeWarning);
    }
    if (constructorArgs.assertion?.warning) {
        warnings.push(constructorArgs.assertion.warning);
    }

    // Determine overall verdict
    let verdict: VerificationVerdict;
    if (!runtime.verified || creation.matchType === 'mismatch') {
        verdict = 'MISMATCH';
    } else if (creation.verified) {
        verdict = creation.matchType === 'full' && runtime.matchType === 'full' ? 'FULL_MATCH' : 'PARTIAL_MATCH';
    } else {
        verdict = runtime.matchType === 'full' ? 'RUNTIME_ONLY_FULL_MATCH' : 'RUNTIME_ONLY_PARTIAL_MATCH';
    }

    // Populate explicit Verified vs Not Verified items for PR audit transparency
    if (creation.verified) {
        verifiedItems.push(`Creation bytecode opcodes (${creation.onChainByteLength} bytes matched tx.input prefix)`);
        if (creation.metadataMatches) {
            const embeddedNote = creation.embeddedCborCount && creation.embeddedCborCount > 0 ? ` + ${creation.embeddedCborCount} embedded child CBOR block(s)` : '';
            verifiedItems.push(
                creation.localCbor
                    ? `Creation CBOR metadata hash (exact byte-for-byte match${embeddedNote})`
                    : `Creation CBOR metadata (absent on both local and on-chain${embeddedNote})`
            );
        } else {
            const embeddedDiffNote =
                creation.embeddedCborMismatches && creation.embeddedCborMismatches > 0 ? ` including ${creation.embeddedCborMismatches} embedded child contract CBOR hash(es)` : '';
            unverifiedItems.push(`Creation CBOR metadata hash differed${embeddedDiffNote} (executable creation bytecode matched)`);
        }
    } else if (creation.matchType === 'unavailable') {
        unverifiedItems.push(`Creation bytecode & constructor arguments (${creation.reason ?? 'deploy tx unavailable'})`);
    } else {
        unverifiedItems.push('Creation bytecode did NOT match deployment tx.input');
    }

    if (runtime.verified) {
        const immNote = runtime.maskedImmutableBytes && runtime.maskedImmutableBytes > 0 ? `, ${runtime.maskedImmutableBytes} immutable byte(s) masked` : '';
        verifiedItems.push(`Runtime bytecode opcodes (${runtime.onChainByteLength} bytes matched eth_getCode${immNote})`);
        if (runtime.metadataMatches) {
            const embeddedNote = runtime.embeddedCborCount && runtime.embeddedCborCount > 0 ? ` + ${runtime.embeddedCborCount} embedded child CBOR block(s)` : '';
            verifiedItems.push(
                runtime.localCbor
                    ? `Runtime CBOR metadata hash (exact byte-for-byte match${embeddedNote})`
                    : `Runtime CBOR metadata (absent on both local and on-chain${embeddedNote})`
            );
        } else {
            const embeddedDiffNote =
                runtime.embeddedCborMismatches && runtime.embeddedCborMismatches > 0 ? ` including ${runtime.embeddedCborMismatches} embedded child contract CBOR hash(es)` : '';
            unverifiedItems.push(`Runtime CBOR metadata hash differed${embeddedDiffNote} (executable runtime bytecode matched)`);
        }
    } else {
        unverifiedItems.push('Runtime bytecode did NOT match on-chain eth_getCode');
    }

    if (deployment.found && deployment.blockNumber !== undefined && deployment.txHash) {
        const factoryLabel = deployment.factory
            ? deployment.factoryName
                ? ` via ${deployment.factoryName} (${deployment.factory}${deployment.factoryBytecodeVerified ? ', factory bytecode verified' : ''})`
                : ` via ${deployment.factory}`
            : '';
        verifiedItems.push(`Deployment transaction (${deployment.method}${factoryLabel} at block ${deployment.blockNumber})`);
    }

    if (constructorArgs.available) {
        if (constructorArgs.decodeWarning) {
            unverifiedItems.push(`Constructor arguments ABI decode (${constructorArgs.decodeWarning})`);
        } else {
            const count = constructorArgs.decoded?.length ?? 0;
            verifiedItems.push(`Constructor arguments cleanly decoded against ABI (${count} parameter${count === 1 ? '' : 's'})`);
        }
    }

    if (constructorArgs.assertion) {
        if (constructorArgs.assertion.matched) {
            verifiedItems.push('Constructor arguments assertion (--constructor-args matched on-chain bytes)');
        } else {
            unverifiedItems.push('Constructor arguments assertion FAILED (--constructor-args did NOT match on-chain bytes)');
        }
    }

    if (immutables.length > 0) {
        const allConsistent = immutables.every((i) => i.consistentAcrossReferences);
        if (allConsistent) {
            verifiedItems.push(`Immutable variables extracted (${immutables.length} variable${immutables.length === 1 ? '' : 's'}, consistent across all bytecode offsets)`);
        } else {
            unverifiedItems.push('One or more immutable variables had inconsistent bytes across references');
        }
    }

    if (linkedLibraries.length > 0) {
        const verifiedLibs = linkedLibraries.filter((l) => l.verified);
        const failedLibs = linkedLibraries.filter((l) => !l.verified);
        if (verifiedLibs.length > 0) {
            const fullCount = verifiedLibs.filter((l) => l.matchType === 'full').length;
            const detail = fullCount === verifiedLibs.length ? 'all FULL MATCH' : `${fullCount} full, ${verifiedLibs.length - fullCount} partial`;
            verifiedItems.push(`Linked libraries runtime bytecode verified (${verifiedLibs.length}/${linkedLibraries.length}, ${detail})`);
        }
        for (const lib of failedLibs) {
            const msg = lib.reason ?? `Linked library ${lib.file}:${lib.name} at ${lib.address} could not be verified (${lib.matchType}).`;
            unverifiedItems.push(msg);
            warnings.push(msg);
        }
    }

    if (git.isGitRepo && git.dirty) {
        const targetMsg = git.targetFileDirty ? ' — including target contract file!' : '';
        warnings.push(`Local git working tree is dirty (${git.dirtyFilesCount} modified/untracked file(s)${targetMsg}).`);
        unverifiedItems.push(`Local git cleanliness (working tree has ${git.dirtyFilesCount} uncommitted change(s)${targetMsg})`);
    } else if (git.isGitRepo && !git.dirty) {
        verifiedItems.push(`Local git working tree is clean at commit ${git.shortCommit}`);
    } else {
        unverifiedItems.push('Git commit provenance (working directory is not a git repository)');
    }

    // Compute pass/fail
    let passed = verdict !== 'MISMATCH';
    const mismatchedLibs = linkedLibraries.filter((l) => l.matchType === 'mismatch');
    if (mismatchedLibs.length > 0) {
        passed = false;
    }
    if (strict && verdict !== 'FULL_MATCH') {
        passed = false;
        warnings.push(`--strict mode requires FULL_MATCH (both creation and runtime bytecode + exact CBOR metadata), but got ${verdict}.`);
    }
    if (strict && linkedLibraries.some((l) => l.matchType !== 'full')) {
        passed = false;
        warnings.push('--strict mode requires all linked libraries to achieve FULL_MATCH.');
    }
    if (constructorArgs.assertion && !constructorArgs.assertion.matched) {
        passed = false;
    }

    return {
        verdict,
        passed,
        strict,
        chainId,
        chainName: KNOWN_CHAINS[chainId],
        address,
        contract: {
            sourcePath: contractTarget.sourcePath,
            contractName: contractTarget.contractName,
        },
        deployment,
        creation,
        runtime,
        constructorArgs,
        immutables,
        linkedLibraries,
        unlinkedLibraries,
        compiler,
        git,
        verifiedItems,
        unverifiedItems,
        warnings,
        verifiedAtIso: new Date().toISOString(),
    };
}

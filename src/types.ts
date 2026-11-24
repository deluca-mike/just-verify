import type { Abi, Address, Hex } from 'viem';

export type SettingSource = 'flag' | 'on-chain CBOR' | 'foundry.toml' | 'remappings.txt' | 'pragma' | 'auto-detected' | 'default';

export interface TrackedSetting<T> {
    value: T;
    source: SettingSource;
    detail?: string;
}

export type BytecodeHashMode = 'ipfs' | 'bzzr1' | 'none';

export interface DecodedCborMetadata {
    rawHex: Hex;
    cborLength: number;
    totalSuffixBytes: number;
    solc?: string;
    ipfs?: string;
    ipfsHex?: Hex;
    bzzr1?: Hex;
    bzzr0?: Hex;
    experimental?: boolean;
    bytecodeHashMode: BytecodeHashMode;
    rawFields: Record<string, unknown>;
}

export interface ByteRange {
    start: number;
    length: number;
}

export type ImmutableReferences = Record<string, ByteRange[]>;

export type LinkReferences = Record<string, Record<string, ByteRange[]>>;

export interface LibraryLink {
    file: string;
    name: string;
    address: Address;
    source?: SettingSource;
}

export interface VerifiedLinkedLibrary {
    file: string;
    name: string;
    address: Address;
    source: SettingSource;
    verified: boolean;
    matchType: 'full' | 'partial' | 'mismatch' | 'unavailable';
    consistentAcrossReferences: boolean;
    reason?: string;
}

export interface RemappingEntry {
    mapping: string;
    source: SettingSource;
}

export interface ResolvedCompilerSettings {
    solcVersion: TrackedSetting<string>;
    optimizerEnabled: TrackedSetting<boolean>;
    optimizerRuns: TrackedSetting<number>;
    viaIr: TrackedSetting<boolean>;
    evmVersion: TrackedSetting<string | undefined>;
    bytecodeHash: TrackedSetting<BytecodeHashMode>;
    cborMetadata: TrackedSetting<boolean>;
    remappings: RemappingEntry[];
    libraries: LibraryLink[];
    foundryProfile?: string;
    foundryTomlUsed: boolean;
    remappingsTxtUsed: boolean;
    remappingsFileUsed?: string;
}

export interface MismatchDiagnostic {
    localByteLength: number;
    onChainByteLength: number;
    firstDiffByteOffset: number | null;
    localHexWindow?: string;
    onChainHexWindow?: string;
    hints: string[];
}

export interface BytecodeCheckResult {
    verified: boolean;
    matchType: 'full' | 'partial' | 'mismatch' | 'unavailable';
    codeMatches: boolean;
    metadataMatches: boolean;
    localCbor?: DecodedCborMetadata;
    onChainCbor?: DecodedCborMetadata;
    embeddedCborCount?: number;
    embeddedCborMismatches?: number;
    localByteLength: number;
    onChainByteLength: number;
    maskedImmutableBytes?: number;
    mismatch?: MismatchDiagnostic;
    reason?: string;
}

export interface DecodedArg {
    name: string;
    type: string;
    value: unknown;
    formatted: string;
}

export interface ConstructorArgsAssertion {
    provided: string;
    matched: boolean;
    expectedHex?: Hex;
    warning?: string;
}

export interface ConstructorArgsResult {
    available: boolean;
    rawHex?: Hex;
    decoded?: DecodedArg[];
    decodeWarning?: string;
    assertion?: ConstructorArgsAssertion;
}

export interface ExtractedImmutable {
    astId: string;
    name: string;
    type: string;
    rawHex: Hex;
    formatted: string;
    offsets: ByteRange[];
    consistentAcrossReferences: boolean;
}

export interface DeploymentInfo {
    found: boolean;
    method: 'CREATE1' | 'CREATE2' | 'tx-hash' | 'unsupported-factory' | 'history-unavailable' | 'unknown';
    blockNumber?: bigint;
    blockTimestamp?: bigint;
    txHash?: Hex;
    deployer?: Address;
    factory?: Address;
    factoryName?: string;
    factoryBytecodeHash?: Hex;
    factoryBytecodeVerified?: boolean;
    salt?: Hex;
    txInput?: Hex;
    searchRange?: {
        minBlock: bigint;
        maxBlock: bigint;
        rpcCalls: number;
    };
    reason?: string;
}

export interface GitProvenance {
    isGitRepo: boolean;
    commit?: string;
    shortCommit?: string;
    branch?: string;
    dirty?: boolean;
    dirtyFilesCount?: number;
    targetFileDirty?: boolean;
}

export type VerificationVerdict = 'FULL_MATCH' | 'PARTIAL_MATCH' | 'RUNTIME_ONLY_FULL_MATCH' | 'RUNTIME_ONLY_PARTIAL_MATCH' | 'MISMATCH';

export interface UnlinkedLibraryInfo {
    file: string;
    name: string;
    offsets: ByteRange[];
}

export interface CompiledLibraryArtifact {
    deployedBytecode: Hex;
    immutableReferences: ImmutableReferences;
    deployedLinkReferences: LinkReferences;
}

export interface CompiledContractOutput {
    sourcePath: string;
    contractName: string;
    abi: Abi;
    creationBytecode: Hex;
    deployedBytecode: Hex;
    immutableReferences: ImmutableReferences;
    creationLinkReferences: LinkReferences;
    deployedLinkReferences: LinkReferences;
    allContracts?: Record<string, Record<string, CompiledLibraryArtifact>>;
    effectiveRemappings?: string[];
    metadataRaw?: string;
    asts: Record<string, unknown>;
    solcBinaryPath: string;
}

export interface VerifyOptions {
    address: Address;
    contract: string;
    rpcUrl: string;
    cwd?: string;
    minBlock?: bigint;
    withinDays?: number;
    txHash?: Hex;
    solcVersion?: string;
    optimizer?: boolean;
    optimizerRuns?: number;
    viaIr?: boolean;
    evmVersion?: string;
    bytecodeHash?: BytecodeHashMode;
    cborMetadata?: boolean;
    profile?: string;
    remappings?: string[];
    remappingsFile?: string;
    noAutoRemappings?: boolean;
    libraries?: string[];
    constructorArgs?: string;
    strict?: boolean;
}

export interface VerificationResult {
    verdict: VerificationVerdict;
    passed: boolean;
    strict: boolean;
    chainId: number;
    chainName?: string;
    address: Address;
    contract: {
        sourcePath: string;
        contractName: string;
    };
    deployment: DeploymentInfo;
    creation: BytecodeCheckResult;
    runtime: BytecodeCheckResult;
    constructorArgs: ConstructorArgsResult;
    immutables: ExtractedImmutable[];
    linkedLibraries: VerifiedLinkedLibrary[];
    unlinkedLibraries: UnlinkedLibraryInfo[];
    compiler: ResolvedCompilerSettings;
    git: GitProvenance;
    verifiedItems: string[];
    unverifiedItems: string[];
    warnings: string[];
    verifiedAtIso: string;
}

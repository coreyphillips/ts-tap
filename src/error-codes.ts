import { AddressErrorCode } from './address/errors';
import { AssetErrorCode } from './asset/errors';
import { CommitmentErrorCode } from './commitment/errors';
import { CourierErrorCode } from './courier/errors';
import { KeyErrorCode } from './crypto/keys';
import { EncodingErrorCode } from './encoding/errors';
import { LightningErrorCode } from './lightning/errors';
import { FundingErrorCode } from './lightning/funding-types';
import { WalletErrorCode } from './errors';
import { MssmtErrorCode } from './mssmt/errors';
import { ProofErrorCode } from './proof/errors';
import { RfqErrorCode } from './rfq/errors';
import { StoreConformanceErrorCode } from './store/conformance';
import { TapchannelErrorCode } from './tapchannel/errors';
import { TapchannelmsgErrorCode } from './tapchannelmsg/errors';
import { TapfreighterErrorCode } from './tapfreighter/errors';
import { TapgardenErrorCode } from './tapgarden/errors';
import { TappsbtErrorCode } from './tappsbt/errors';
import { TapscriptErrorCode } from './tapscript/errors';
import { ScriptErrorCode } from './tapscript/script-errors';
import { AllocationErrorCode } from './tapsend/allocation';
import { TapsendErrorCode } from './tapsend/errors';
import { VmErrorCode } from './vm/errors';

/**
 * Every code table, by the name the code reference uses for it. A code
 * missing from here is not a {@link TapErrorCode}, so it cannot be thrown.
 * src/errors.ts imports this module only as types, which keeps the tables
 * free to import TapError.
 */
export const ERROR_CODE_TABLES = {
	address: AddressErrorCode,
	allocation: AllocationErrorCode,
	asset: AssetErrorCode,
	commitment: CommitmentErrorCode,
	courier: CourierErrorCode,
	crypto: KeyErrorCode,
	encoding: EncodingErrorCode,
	funding: FundingErrorCode,
	lightning: LightningErrorCode,
	mssmt: MssmtErrorCode,
	proof: ProofErrorCode,
	rfq: RfqErrorCode,
	script: ScriptErrorCode,
	store: { Conformance: StoreConformanceErrorCode },
	tapchannel: TapchannelErrorCode,
	tapchannelmsg: TapchannelmsgErrorCode,
	tapfreighter: TapfreighterErrorCode,
	tapgarden: TapgardenErrorCode,
	tappsbt: TappsbtErrorCode,
	tapscript: TapscriptErrorCode,
	tapsend: TapsendErrorCode,
	vm: VmErrorCode,
	wallet: WalletErrorCode
} as const;

type Tables = typeof ERROR_CODE_TABLES;

/** The codes of each table in {@link ERROR_CODE_TABLES}. */
export type CoreErrorCodes = {
	[K in keyof Tables]: Tables[K][keyof Tables[K]];
};

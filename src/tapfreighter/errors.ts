export const TapfreighterErrorCode = {
	AnchorSpent: 'tapfreighter.anchor_spent',
	ParcelNotFound: 'tapfreighter.parcel_not_found',
	InvalidState: 'tapfreighter.invalid_state',
	InsufficientBalance: 'tapfreighter.insufficient_balance',
	MissingDerivation: 'tapfreighter.missing_derivation',
	ProofNotFound: 'tapfreighter.proof_not_found',
	/** More than one anchor holds the asset ID and script key, so an export must name one. */
	AmbiguousProof: 'tapfreighter.ambiguous_proof',
	InvalidProof: 'tapfreighter.invalid_proof',
	InvalidRequest: 'tapfreighter.invalid_request',
	InvalidAnchor: 'tapfreighter.invalid_anchor',
	CourierRequired: 'tapfreighter.courier_required',
	AddressNotFound: 'tapfreighter.address_not_found',
	NotOwned: 'tapfreighter.not_owned',
	UnsupportedCourier: 'tapfreighter.unsupported_courier',
	/** The key ring returned a key that already identifies a stored record. */
	KeyReused: 'tapfreighter.key_reused',
	/** The parcel was cancelled and will never be sent. */
	ParcelCancelled: 'tapfreighter.parcel_cancelled',
	/** The parcel reached Broadcast, so its transaction may be on the network. */
	NotCancellable: 'tapfreighter.not_cancellable',
	/** A conflicting spend of the parcel's inputs confirmed, so it will never complete. */
	ParcelAbandoned: 'tapfreighter.parcel_abandoned',
	/** The wallet cannot bump the fee, or the parcel is not waiting to confirm. */
	NotBumpable: 'tapfreighter.not_bumpable'
} as const;

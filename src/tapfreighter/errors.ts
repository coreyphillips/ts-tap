export const TapfreighterErrorCode = {
	AnchorSpent: 'ERR_TAPFREIGHTER_ANCHOR_SPENT',
	ParcelNotFound: 'ERR_TAPFREIGHTER_PARCEL_NOT_FOUND',
	InvalidState: 'ERR_TAPFREIGHTER_INVALID_STATE',
	/** The wallet's spendable assets cannot cover the send, reserved ones included. */
	InsufficientBalance: 'ERR_TAPFREIGHTER_INSUFFICIENT_BALANCE',
	/**
	 * Assets the send needs are reserved by another send that has not
	 * finished. Retrying once that send completes or is cancelled may succeed.
	 */
	ReservationConflict: 'ERR_TAPFREIGHTER_RESERVATION_CONFLICT',
	MissingDerivation: 'ERR_TAPFREIGHTER_MISSING_DERIVATION',
	ProofNotFound: 'ERR_TAPFREIGHTER_PROOF_NOT_FOUND',
	/** More than one anchor holds the asset ID and script key, so an export must name one. */
	AmbiguousProof: 'ERR_TAPFREIGHTER_AMBIGUOUS_PROOF',
	InvalidProof: 'ERR_TAPFREIGHTER_INVALID_PROOF',
	InvalidRequest: 'ERR_TAPFREIGHTER_INVALID_REQUEST',
	InvalidAnchor: 'ERR_TAPFREIGHTER_INVALID_ANCHOR',
	CourierRequired: 'ERR_TAPFREIGHTER_COURIER_REQUIRED',
	AddressNotFound: 'ERR_TAPFREIGHTER_ADDRESS_NOT_FOUND',
	NotOwned: 'ERR_TAPFREIGHTER_NOT_OWNED',
	UnsupportedCourier: 'ERR_TAPFREIGHTER_UNSUPPORTED_COURIER',
	/** The key ring returned a key that already identifies a stored record. */
	KeyReused: 'ERR_TAPFREIGHTER_KEY_REUSED',
	/** The parcel was cancelled and will never be sent. */
	ParcelCancelled: 'ERR_TAPFREIGHTER_PARCEL_CANCELLED',
	/** The parcel reached Broadcast, so its transaction may be on the network. */
	NotCancellable: 'ERR_TAPFREIGHTER_NOT_CANCELLABLE',
	/** An input the caller named cannot be spent. The detail says which and why. */
	InputUnavailable: 'ERR_TAPFREIGHTER_INPUT_UNAVAILABLE',
	/** Another send took the inputs after this parcel's reservation expired. */
	LeaseExpired: 'ERR_TAPFREIGHTER_LEASE_EXPIRED'
} as const;

export type TapfreighterErrorCode =
	(typeof TapfreighterErrorCode)[keyof typeof TapfreighterErrorCode];

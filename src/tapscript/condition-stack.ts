const NO_FALSE = -1;

/**
 * The OP_IF condition stack, stored as its depth and the position of its
 * first false entry (Bitcoin Core's ConditionStack). Entries above the first
 * false one are popped before it and never decide whether an opcode runs, so
 * their values need not be kept. Every operation is constant time, which
 * matters because tapscript has no opcode limit and no nesting limit.
 */
export class ConditionStack {
	private size = 0;
	private firstFalse = NO_FALSE;

	get length(): number {
		return this.size;
	}

	/** True when every entry is true, so the current opcode executes. */
	allTrue(): boolean {
		return this.firstFalse === NO_FALSE;
	}

	push(v: boolean): void {
		if (!v && this.firstFalse === NO_FALSE) this.firstFalse = this.size;
		this.size++;
	}

	/** Removes the top entry. The caller checks that the stack is not empty. */
	pop(): void {
		this.size--;
		if (this.firstFalse === this.size) this.firstFalse = NO_FALSE;
	}

	/** Negates the top entry. The caller checks that the stack is not empty. */
	toggleTop(): void {
		const top = this.size - 1;
		if (this.firstFalse === NO_FALSE) this.firstFalse = top;
		else if (this.firstFalse === top) this.firstFalse = NO_FALSE;
	}
}

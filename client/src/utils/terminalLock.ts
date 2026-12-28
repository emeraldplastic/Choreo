export interface TerminalInputLock {
  holderId: string;
  holderName: string;
  holderColor: string;
  acquiredAt: number;
  lastActivityAt: number;
  expiresAt: number;
}

export type LockOwnership = 'unlocked' | 'self' | 'other';

export interface TerminalLockViewModel {
  ownership: LockOwnership;
  label: string;
  canType: boolean;
  canTakeControl: boolean;
  canReleaseControl: boolean;
  holderColor: string | null;
}

/**
 * Derives UI arbitration state from a room's active terminal input lock and local peer identity.
 */
export function resolveTerminalLockView(
  lock: TerminalInputLock | null | undefined,
  localPeerId: string | null | undefined,
  isInteractive: boolean,
): TerminalLockViewModel {
  if (!isInteractive || !lock) {
    return {
      ownership: 'unlocked',
      label: isInteractive ? 'Input unlocked' : 'Idle',
      canType: isInteractive,
      canTakeControl: isInteractive,
      canReleaseControl: false,
      holderColor: null,
    };
  }

  if (localPeerId && lock.holderId === localPeerId) {
    return {
      ownership: 'self',
      label: 'You have control',
      canType: true,
      canTakeControl: false,
      canReleaseControl: true,
      holderColor: lock.holderColor || '#3fb950',
    };
  }

  return {
    ownership: 'other',
    label: `Input locked by ${lock.holderName || 'Peer'}`,
    canType: false,
    canTakeControl: true,
    canReleaseControl: false,
    holderColor: lock.holderColor || '#d29922',
  };
}

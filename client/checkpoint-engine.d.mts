export function offlinePolicy(scenario: Record<string, any>): 'disabled' | 'optional' | 'required';
export function validateCheckpointScenario(scenario: Record<string, any>, options?: {playable?: boolean}): Record<string, any>;
export function newCheckpointState(scenario: Record<string, any>, now?: number): Record<string, any>;
export function checkpointView(scenario: Record<string, any>, state: Record<string, any>): Record<string, any>;
export function checkpointCommand(scenario: Record<string, any>, state: Record<string, any>, type: string, payload?: Record<string, any>, now?: number): {state: Record<string, any>; messages: Array<{type: string; payload: Record<string, any>}>};
export function distanceMeters(a: {lat: number; lon: number}, b: {lat: number; lon: number}): number;

export function restoreCheckpointState(scenario: Record<string, any>, saved?: Record<string, any>): Record<string, any>;

export function validateGameComponents(scenario: Record<string, any>): Record<string, any>;

export function unlockCipherTool(scenario: Record<string, any>, state: Record<string, any>, payload: Record<string, any>): {state: Record<string, any>; messages: Array<{type: string; payload: Record<string, any>}>};

export function uploadEncryptedBackup(directory: string, created?: Date): Promise<{ enabled: false } | { enabled: true; object: string; bytes: number }>;

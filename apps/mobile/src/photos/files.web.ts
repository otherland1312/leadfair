// The design gallery's stand-in for files.ts (react-native-web has no app storage): no cache, so avatars show
// initials or the photo URL given to them.
export const storedPhoto = (_sha: string): string | null => null;
export const downloadPhoto = async (_url: string, _sha: string): Promise<string | null> => null;
export const deletePhoto = (_sha: string): void => {};

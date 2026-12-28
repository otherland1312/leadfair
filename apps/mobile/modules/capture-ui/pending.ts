// One-shot hand-over from the import screen back to the camera ("3 leads added" toast),
// without route params (the import screen returns with router.back()).
let added = 0;
export const setImportedCount = (n: number) => {
  added = n;
};
export const takeImportedCount = (): number => {
  const n = added;
  added = 0;
  return n;
};

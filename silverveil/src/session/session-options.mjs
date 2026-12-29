// Each host can select a different switch without baking its environment
// variable names into the shared file and frame formats.
export const sessionOptions = {
  dialogTime: () => process.env.SILVERVEIL_DIALOG_TIME !== '0',
  sessionRust: () => process.env.SILVERVEIL_SESSIONS_RUST !== '0',
};

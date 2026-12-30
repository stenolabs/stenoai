// Whether the chat on screen has files attached, or still being read, that were
// not sent yet. They live in the page and are gone once it is left.
let unsent = false;

export const setUnsentAttachments = (value: boolean) => {
  unsent = value;
};
export const hasUnsentAttachments = () => unsent;

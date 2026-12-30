export const foldersKeys = {
  all: ['folders'] as const,
  list: () => [...foldersKeys.all, 'list'] as const,
};

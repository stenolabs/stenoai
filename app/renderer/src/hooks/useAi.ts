import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ipc } from '@/lib/ipc';
import { unwrap } from '@/lib/result';
import type { AiProvider, CloudKeyService, CloudProvider } from '@/lib/ipc';
import { modelsKeys } from '@/hooks/useModels';

export const aiKeys = {
  all: ['ai'] as const,
  provider: () => [...aiKeys.all, 'provider'] as const,
};

export function useAiProvider(options: { refetchOnMount?: 'always' } = {}) {
  return useQuery({
    ...options,
    queryKey: aiKeys.provider(),
    queryFn: async () => unwrap(await ipc().ai.getProvider()),
  });
}

export function useSetAiProvider() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (p: AiProvider) => unwrap(await ipc().ai.setProvider(p)),
    onMutate: async (p) => {
      await qc.cancelQueries({ queryKey: aiKeys.provider() });
      const previous = qc.getQueryData(aiKeys.provider());
      qc.setQueryData(aiKeys.provider(), (old: Record<string, unknown> | undefined) => ({
        ...old,
        ai_provider: p,
      }));
      return { previous };
    },
    onError: (_err, _p, ctx) => {
      if (ctx?.previous !== undefined) qc.setQueryData(aiKeys.provider(), ctx.previous);
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: aiKeys.provider() });
      qc.invalidateQueries({ queryKey: modelsKeys.list() });
    },
  });
}

export function useSetRemoteOllamaUrl() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (url: string) => unwrap(await ipc().ai.setRemoteOllamaUrl(url)),
    onSuccess: () => qc.invalidateQueries({ queryKey: aiKeys.provider() }),
  });
}

export function useTestRemoteOllama() {
  return useMutation({
    mutationFn: async (url: string) => unwrap(await ipc().ai.testRemoteOllama(url)),
  });
}

export function useSetCloudApiUrl() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ url, provider }: { url: string; provider: 'custom' | 'litellm' }) =>
      unwrap(await ipc().ai.setCloudApiUrl(url, provider)),
    onSuccess: () => qc.invalidateQueries({ queryKey: aiKeys.provider() }),
  });
}

export function useSetCloudApiKey() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ key, service }: { key: string; service: CloudKeyService }) =>
      unwrap(await ipc().ai.setCloudApiKey(key, service)),
    onSuccess: () => qc.invalidateQueries({ queryKey: aiKeys.provider() }),
  });
}

export function useSetCloudProvider() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (p: CloudProvider) => unwrap(await ipc().ai.setCloudProvider(p)),
    onSuccess: () => qc.invalidateQueries({ queryKey: aiKeys.provider() }),
  });
}

export function useSetCloudModel() {
  const qc = useQueryClient();
  return useMutation({
    // `provider` when the model belongs to that service whatever is selected by now.
    mutationFn: async (m: string | { model: string; provider: 'litellm' | 'openrouter' }) =>
      unwrap(await (typeof m === 'string' ? ipc().ai.setCloudModel(m) : ipc().ai.setCloudModel(m.model, m.provider))),
    onSuccess: () => qc.invalidateQueries({ queryKey: aiKeys.provider() }),
  });
}

export function useSetBedrockRegion() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (region: string) => unwrap(await ipc().ai.setBedrockRegion(region)),
    onSuccess: () => qc.invalidateQueries({ queryKey: aiKeys.provider() }),
  });
}

export function useSetBedrockInferenceProfile() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (profile: string) =>
      unwrap(await ipc().ai.setBedrockInferenceProfile(profile)),
    onSuccess: () => qc.invalidateQueries({ queryKey: aiKeys.provider() }),
  });
}

export function useTestCloudApi() {
  return useMutation({
    mutationFn: async () => unwrap(await ipc().ai.testCloudApi()),
  });
}

/** LiteLLM: the models the configured gateway lists (GET /v1/models). */
export function useListCloudModels() {
  return useMutation({
    mutationFn: async () => unwrap(await ipc().ai.listCloudModels()),
  });
}

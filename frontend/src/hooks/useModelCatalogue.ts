import { useEffect, useState } from 'react';
import { getModelCatalogue as getInstructorCatalogue } from '@/services/instructorService';
import { getModelCatalogue as getAdminCatalogue } from '@/services/adminApiService';
import type { ModelCatalogue } from '@/lib/model-options';

export interface UseModelCatalogueResult {
  /** Null until loaded. */
  catalogue: ModelCatalogue | null;
  failed: boolean;
}

/** Admins get the full catalogue (disabled models with reasons); instructors get enabled models only. */
export function useModelCatalogue(role: 'admin' | 'instructor'): UseModelCatalogueResult {
  const [result, setResult] = useState<{
    role: string;
    catalogue: ModelCatalogue | null;
    failed: boolean;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    (role === 'admin' ? getAdminCatalogue() : getInstructorCatalogue())
      .then((loaded) => { if (!cancelled) setResult({ role, catalogue: loaded, failed: false }); })
      .catch(() => { if (!cancelled) setResult({ role, catalogue: null, failed: true }); });
    return () => { cancelled = true; };
  }, [role]);

  // A result for a different role is stale and treated as not yet loaded.
  const current = result?.role === role ? result : null;
  return { catalogue: current?.catalogue ?? null, failed: current?.failed ?? false };
}

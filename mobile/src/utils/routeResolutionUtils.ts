import { RoutePlan } from '../types';

const LEGACY_INVALID_ROUTE_IDS = new Set([
  'route-cachar-01',
  'route-karimganj-01',
  'route-aizawl-01',
  'route-hailakandi-01',
  'route-dharmanagar-01',
]);

const GENERIC_AREA_TOKENS = new Set([
  'road',
  'rd',
  'hospital',
  'bazar',
  'bazaar',
  'town',
  'area',
  'station',
  'point',
  'city',
  'civil',
  'district',
  'medical',
  'clinic',
  'chamber',
  'market',
  'center',
  'centre',
  'central',
  'north',
  'south',
  'east',
  'west',
  'main',
  'core',
  'belt',
  'complex',
  'quarter',
  'quater',
]);

export interface RouteResolutionInput {
  explicitRouteId?: string | null;
  district?: string | null;
  area?: string | null;
  clinicAddress?: string | null;
  clinicName?: string | null;
  headquarter?: string | null;
  routeType?: string | null;
}

export interface RouteResolutionResult {
  status: 'RESOLVED' | 'UNRESOLVED' | 'AMBIGUOUS' | 'INVALID_ROUTE';
  routeId?: string;
  route?: RoutePlan;
  candidates: RoutePlan[];
  error?: string;
}

export function isLegacyInvalidRouteId(routeId?: string | null): boolean {
  if (!routeId) return true;
  const normalized = routeId.trim().toLowerCase();
  if (!normalized) return true;
  return LEGACY_INVALID_ROUTE_IDS.has(normalized) || normalized.startsWith('route-');
}

export function isValidCanonicalRouteId(routeId: string | null | undefined, routes: RoutePlan[]): boolean {
  if (!routeId || isLegacyInvalidRouteId(routeId)) return false;
  return routes.some((r) => r.id === routeId);
}

function normalizeText(value?: string | null): string {
  return (value || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

function tokenizeSpecific(value?: string | null): string[] {
  return normalizeText(value)
    .split(' ')
    .filter((t) => t.length >= 4 && !GENERIC_AREA_TOKENS.has(t));
}

/**
 * Resolves a doctor's canonical routeId from public.routes using explicit selection
 * or reliable district + area/clinic/HQ/routeType matching.
 * Never guesses by district alone and never falls back to legacy route-cachar-01.
 */
export function resolveDoctorRouteId(
  input: RouteResolutionInput,
  routes: RoutePlan[]
): RouteResolutionResult {
  const activeRoutes = routes.filter((r) => !isLegacyInvalidRouteId(r.id));
  const normDistrict = normalizeText(input.district);
  const districtRoutes = normDistrict
    ? activeRoutes.filter((r) => normalizeText(r.district) === normDistrict)
    : activeRoutes;

  // 1. Explicit routeId path: strictly validate against canonical route master
  if (input.explicitRouteId && input.explicitRouteId.trim()) {
    const cleanId = input.explicitRouteId.trim();
    if (isLegacyInvalidRouteId(cleanId)) {
      return {
        status: 'INVALID_ROUTE',
        candidates: districtRoutes,
        error: `Legacy or invalid route ID "${cleanId}" is not allowed. Please select an active route.`,
      };
    }
    const matched = activeRoutes.find((r) => r.id === cleanId);
    if (!matched) {
      return {
        status: 'INVALID_ROUTE',
        candidates: districtRoutes,
        error: `Route ID "${cleanId}" was not found in the active route master.`,
      };
    }
    if (normDistrict && normalizeText(matched.district) !== normDistrict) {
      return {
        status: 'INVALID_ROUTE',
        candidates: districtRoutes,
        error: `Route "${matched.name}" belongs to ${matched.district}, not ${input.district}.`,
      };
    }
    return {
      status: 'RESOLVED',
      routeId: matched.id,
      route: matched,
      candidates: [matched],
    };
  }

  // 2. Require district + location signals; never resolve by district alone
  if (districtRoutes.length === 0) {
    return {
      status: 'UNRESOLVED',
      candidates: activeRoutes,
      error: input.district
        ? `No active routes found for district "${input.district}". Please select a route explicitly.`
        : 'District and route selection are required.',
    };
  }

  const locationText = normalizeText(
    [input.area, input.clinicAddress, input.clinicName].filter(Boolean).join(' ')
  );
  if (!locationText) {
    return {
      status: 'UNRESOLVED',
      candidates: districtRoutes,
      error: 'Area/clinic details are required to match a route. Please select a route explicitly.',
    };
  }

  const normHq = normalizeText(input.headquarter);
  const normRouteType = normalizeText(input.routeType);

  const scored: { route: RoutePlan; areaScore: number; totalScore: number }[] = [];

  for (const r of districtRoutes) {
    let areaScore = 0;

    // Exact/phrase match against configured route.areas[]
    for (const areaEntry of r.areas || []) {
      const normArea = normalizeText(areaEntry);
      if (!normArea) continue;
      if (locationText.includes(normArea)) {
        areaScore = Math.max(areaScore, 100 + normArea.length);
      } else {
        const tokens = tokenizeSpecific(areaEntry);
        const hits = tokens.filter((tok) => locationText.includes(tok));
        if (hits.length > 0) {
          areaScore = Math.max(areaScore, hits.length * 25);
        }
      }
    }

    // Specific tokens from route name itself (excluding district name)
    const nameTokens = tokenizeSpecific(r.name).filter((t) => t !== normDistrict);
    const nameHits = nameTokens.filter((tok) => locationText.includes(tok));
    if (nameHits.length > 0) {
      areaScore = Math.max(areaScore, nameHits.length * 22);
    }

    if (areaScore < 22) continue;

    let totalScore = areaScore;
    if (normRouteType && normalizeText(r.routeType) === normRouteType) {
      totalScore += 15;
    }
    if (normHq && r.parentHq && normHq.includes(normalizeText(r.parentHq))) {
      totalScore += 10;
    }

    scored.push({ route: r, areaScore, totalScore });
  }

  if (scored.length === 0) {
    return {
      status: 'UNRESOLVED',
      candidates: districtRoutes,
      error: `No reliable route match found for "${input.area || input.clinicAddress}" in ${input.district}. Please select a route explicitly.`,
    };
  }

  scored.sort((a, b) => b.totalScore - a.totalScore);
  const top = scored[0];
  const tied = scored.filter((s) => s.totalScore === top.totalScore);

  if (tied.length > 1) {
    return {
      status: 'AMBIGUOUS',
      candidates: tied.map((t) => t.route),
      error: `Multiple routes match "${input.area || input.clinicAddress}" in ${input.district}. Please select the exact route.`,
    };
  }

  return {
    status: 'RESOLVED',
    routeId: top.route.id,
    route: top.route,
    candidates: [top.route],
  };
}

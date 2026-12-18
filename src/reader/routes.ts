import {
  RouteDecorator,
  RoutingSetup,
  SourceClass,
  VERSION_NEUTRAL,
} from "./source.js";

/** One way the application may mount a handler: the routes it would then have. */
export interface RouteGroup {
  routes: Array<{ httpMethod: string; path: string }>;
}

/**
 * The routes a handler may be recorded under, likeliest first.
 *
 * The path is asked for by equality, so it has to be spelled the way Nest's
 * router spells it: `/prefix/v1/controller/method`. What the decorators say
 * is certain; the prefix and the versioning come from main.ts and may be set
 * some other way, so the spelling without them is tried as well. The groups
 * are alternatives - the first with data is the handler's - while the routes
 * within one group are all the handler's at once.
 */
export function routeGroups(
  source: SourceClass,
  routes: RouteDecorator[],
  setup: RoutingSetup,
  configuredPrefix: string,
): RouteGroup[] {
  const { controller } = source;
  if (!controller?.paths || routes.some(({ paths }) => !paths)) {
    return [];
  }
  const prefixes = unique([
    ...(configuredPrefix ? [configuredPrefix] : []),
    setup.globalPrefix ?? "",
    "",
  ]);
  const versioned = [setup.versioning, null].filter(
    (versioning, index, all) => all.indexOf(versioning) === index,
  );
  const groups = prefixes.flatMap((prefix) =>
    versioned.map((versioning): RouteGroup => ({
      routes: routes.flatMap((route) =>
        versionSegments(route, controller.versions, versioning).flatMap(
          (version) =>
            controller.paths!.flatMap((controllerPath) =>
              route.paths!.map((path) => ({
                httpMethod: route.httpMethod,
                path: joinPath(prefix, version, controllerPath, path),
              })),
            ),
        ),
      ),
    })),
  );
  const seen = new Set<string>();
  return groups.filter((group) => {
    const key = JSON.stringify(group.routes);
    return !seen.has(key) && seen.add(key);
  });
}

/** The path segment of each version a route answers; `""` for none. */
function versionSegments(
  route: RouteDecorator,
  controllerVersions: RouteDecorator["versions"],
  versioning: RoutingSetup["versioning"],
): string[] {
  if (!versioning) {
    return [""];
  }
  const versions =
    route.versions ?? controllerVersions ?? versioning.defaultVersions;
  return versions.length === 0
    ? [""]
    : versions.map((version) =>
        version === VERSION_NEUTRAL ? "" : `${versioning.prefix}${version}`,
      );
}

function joinPath(...parts: string[]): string {
  const segments = parts
    .map((part) => part.replace(/^\/+|\/+$/g, ""))
    .filter(Boolean);
  return `/${segments.join("/")}`;
}

const unique = <T>(values: T[]) => [...new Set(values)];

import type { Locale } from "./i18n/config";
export const githubUrl = "https://github.com/bigbigbig2/EEngine";
export const publicApiUrl = githubUrl + "/blob/master/README.md#user-api";
// Curated site docs are a later slice; never link to a nonexistent local route.
export const docsUrl = githubUrl + "/blob/master/docs/README.md";
export const architectureUrl = githubUrl + "/blob/master/docs/architecture/native-shading.md";
export const localizedHome = (locale: Locale) => `/${locale}`;

/** Compact output-only physical probe product. The raw 288 B estimator bank
 * remains the independent history owner. The previous bank is reused as
 * this 112 B product only after all current history reads have finished. */
export const PRIMARY_INCIDENT_DISPLAY_BYTES=112;
export const PRIMARY_INCIDENT_DISPLAY_WGSL=/* wgsl */`
struct PrimaryIncidentDisplay{
 specularCount:vec4f,
 diffuseStatus:vec4f,
 representativeKernel:vec4f, // RGB actual specular response, w actual cosine
 positionRadius:vec4f,
 identityTemporal:vec4u, // oct8, physical visibility slot+1, temporal weight bitcast, reserved
 sample:IncidentAngularSample,
}
`;

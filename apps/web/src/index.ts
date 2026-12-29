import { imageClaims, type ClaimEvidence } from '@selection/core';

export const previewCaption = (claims: ClaimEvidence[]) => imageClaims(claims).join(' · ');

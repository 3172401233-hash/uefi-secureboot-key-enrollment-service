export function verifySignature(signerId, anchorIds, directory, revokedIds = []) {
  const anchors = new Set(anchorIds);
  const revoked = new Set(revokedIds);
  const { chain, anchor, missing, cyclic } = directory.chain(signerId);
  const reasons = [];

  if (missing) reasons.push(`unknown signer key "${missing}"`);
  if (cyclic) reasons.push(`cyclic issuer chain anchored at "${anchor}"`);
  const revokedInChain = chain.filter((id) => revoked.has(id));
  if (revokedInChain.length) {
    reasons.push(`revoked key in signature chain: ${revokedInChain.join(', ')}`);
  }
  const trustedEntry = chain.find((id) => anchors.has(id));
  if (!missing && !cyclic && !trustedEntry) {
    reasons.push(`no key in signature chain [${chain.join(' -> ')}] is present in db or shim trust`);
  }

  return {
    ok: reasons.length === 0,
    signer: signerId,
    chain,
    anchor,
    trustedEntry: trustedEntry ?? null,
    reasons,
  };
}

export function checkCompatibility(bundle, artifacts, directory) {
  if (!artifacts || !artifacts.shim) {
    return { compatible: false, reasons: ['no shim present in artifact set'], shim: null, images: [] };
  }

  const shim = verifySignature(artifacts.shim.signer, bundle.db, directory, bundle.dbx);
  const imageAnchors = new Set([...bundle.db, ...(artifacts.shim.trusted ?? [])]);
  const images = (artifacts.images ?? []).map((image) => ({
    id: image.id,
    ...verifySignature(image.signer, imageAnchors, directory, bundle.dbx),
  }));

  const reasons = [];
  if (!shim.ok) reasons.push(...shim.reasons.map((reason) => `shim ${artifacts.shim.id}: ${reason}`));
  for (const result of images) {
    if (!result.ok) reasons.push(...result.reasons.map((reason) => `image ${result.id}: ${reason}`));
  }

  return { compatible: reasons.length === 0, shim, images, reasons };
}

export function isBootable(bundle, artifacts, directory) {
  return checkCompatibility(bundle, artifacts, directory);
}

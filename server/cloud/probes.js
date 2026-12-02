import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { validIpHealthEvidence } from '../shared-ip-health.js';
import { poolProbeOnline } from '../pool-health-check.js';
import { supportsPoolHealthCheck } from '../../shared/probe-capabilities.js';

export function canonicalCloudIp(value) {
  const addr = String(value || '').split('/')[0].trim();
  if (net.isIPv4(addr)) return addr;
  if (net.isIPv6(addr)) {
    try { return new URL('http://[' + addr + ']/').hostname.slice(1, -1); }
    catch { return ''; }
  }
  return '';
}

export function cloudProbeConfig(rule) {
  const checkType = rule.checkType === 'ping' ? 'ping' : 'tcp';
  return { checkType, timeout: rule.timeout ?? 5, checkRounds: rule.checkRounds ?? 3,
    attemptsPerRound: rule.attemptsPerRound ?? (checkType === 'ping' ? 3 : 2), interval: 5,
    ...(checkType === 'tcp' ? { port: rule.port ?? 22 } : {}) };
}
const networkFailure = /^(?:\d+ rounds x \d+ attempts failed: )?(?:ping failed|round timeout|timed out|\[errno \d+\] connection (?:timed out|refused)|command .+ timed out after .+)$/i;

function targetIdentity(target) {
  return JSON.stringify([target.address, target.checkType, target.port, target.timeout, target.checkRounds,
    target.attemptsPerRound, target.allowPrivate, target.policyId, [...target.probeIds].sort()]);
}

export function cloudTargetFailure(target, probes, now) {
  if (target.enabled === false || target.health !== 'down') return null;
  const enabled = new Map(probes.filter(probe => probe.enabled !== false).map(probe => [probe.id, probe]));
  const probeIds = target.probeIds.filter(id => enabled.has(id));
  if (!probeIds.length) return null;
  const first = target.observations?.[probeIds[0]];
  const address = first?.resolvedAddresses?.length === 1 ? canonicalCloudIp(first.resolvedAddresses[0]) : '';
  if (!address || net.isIP(target.address) && canonicalCloudIp(target.address) !== address) return null;
  let observedAt = now;
  let startedAt = now;
  for (const id of probeIds) {
    const observation = target.observations?.[id];
    const checkedAt = observation?.sampleFinishedAt;
    const start = observation?.sampleStartedAt;
    if (!poolProbeOnline(enabled.get(id), now) || !Number.isSafeInteger(checkedAt) || !Number.isSafeInteger(start)
      || checkedAt > now + 5000 || now - checkedAt > 120000 || start > checkedAt || checkedAt - start > 12 * 60000
      || observation.networkFailure !== true || observation.ok !== false || !networkFailure.test(observation.error)
      || observation.checkMarker !== (target.checkNowAt || '')
      || observation.resolvedAddresses?.length !== 1 || canonicalCloudIp(observation.resolvedAddresses[0]) !== address
      || !validIpHealthEvidence(address, target, observation)) return null;
    observedAt = Math.min(observedAt, checkedAt);
    startedAt = Math.min(startedAt, start);
  }
  return { address, targetId: target.id, identity: targetIdentity(target), probeIds, startedAt, observedAt, expiresAt: observedAt + 300000 };
}

export function matchesCloudTargetFailure(evidence, target, config, probeIds) {
  if (!target || target.enabled === false || !probeIds.length
    || evidence.identity !== targetIdentity(target) || !probeIds.every(id => evidence.probeIds.includes(id))
    || target.checkType !== config.checkType || target.timeout < config.timeout || target.checkRounds < config.checkRounds
    || target.attemptsPerRound < config.attemptsPerRound || (config.checkType === 'tcp' && target.port !== config.port)) return false;
  return !Object.values(target.observations || {}).some(observation => observation.ok === true
    && Date.parse(observation.checkedAt) >= evidence.observedAt && canonicalCloudIp(observation.successfulAddress) === evidence.address);
}

export function selectedCloudProbes(pool, probes, rule, now, allowPartial = false) {
  const selected = rule.probeIds.length ? rule.probeIds : pool.probeIds || [];
  if (!selected.length || !selected.every(id => pool.probeIds?.includes(id))) return [];
  const current = new Map(probes.map(probe => [probe.id, probe]));
  const available = id => poolProbeOnline(current.get(id), now)
    && (rule.checkType !== 'ping' || supportsPoolHealthCheck(current.get(id)?.agentVersion));
  const ready = allowPartial ? selected.some(available) : selected.every(available);
  return ready ? selected : [];
}

export function newCloudCheck(address, probeIds, config, now) {
  return { id: 'cloud-' + randomUUID(), address, probeIds, config, startedAt: now,
    deadline: now + Math.max(90000, (60 + config.checkRounds * (config.timeout + 1)) * 1000), reports: {} };
}

export const cloudPingSucceeded = check => check.config?.checkType === 'ping' && Object.values(check.reports).includes(true);

export function cloudProbeTarget(check, probeId, now) {
  if (!check || now >= check.deadline || !check.probeIds.includes(probeId) || Object.hasOwn(check.reports, probeId)
    || cloudPingSucceeded(check)) return null;
  const config = check.config || cloudProbeConfig({ port: check.port });
  return { ...config, id: check.id, checkNowAt: check.id, address: check.address, allowPrivate: false,
    ...(config.checkType === 'ping' ? { poolCheckId: check.id } : {}) };
}

export function applyCloudReport(check, probeId, raw, now) {
  const target = cloudProbeTarget(check, probeId, now);
  if (!target || raw.checkMarker !== check.id) return false;
  if (!validIpHealthEvidence(check.address, target, raw)) return false;
  if (raw.ok && canonicalCloudIp(raw.successfulAddress) !== check.address) return false;
  if (!raw.ok && (raw.networkFailure === false || !networkFailure.test(String(raw.error)))) return false;
  check.reports[probeId] = raw.ok === true;
  return true;
}

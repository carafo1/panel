/**
 * Connection steps shown by the website wizard and Domains & SSL come from
 * one pure helper, keyed by the domain record's connection method (D12), and
 * the site status wording is shared by the list and the detail header (D10).
 */
import { describe, it, expect } from 'bun:test'
import { connectPlan, UNKNOWN_SERVER_ADDRESS } from '../../src/components/hosting/domain-connect'
import { splitHostname, normalizeDomainInput } from '../../src/lib/hostname-zone'
import { describeSiteStatus, lastDeployLine } from '../../src/components/hosting/site/site-status'

describe('splitHostname', () => {
  it('apex and multi-label suffixes are the zone itself', () => {
    expect(splitHostname('example.com')).toEqual({ zone: 'example.com', name: '@', isSubdomain: false })
    expect(splitHostname('example.co.uk')).toEqual({ zone: 'example.co.uk', name: '@', isSubdomain: false })
    expect(splitHostname('Example.COM.')).toEqual({ zone: 'example.com', name: '@', isSubdomain: false })
  })
  it('subdomains name the label inside their zone', () => {
    expect(splitHostname('shop.example.com')).toEqual({ zone: 'example.com', name: 'shop', isSubdomain: true })
    expect(splitHostname('a.b.example.co.uk')).toEqual({ zone: 'example.co.uk', name: 'a.b', isSubdomain: true })
  })
})

describe('normalizeDomainInput', () => {
  it('keeps only the hostname of a pasted address', () => {
    expect(normalizeDomainInput('https://www.Example.com/shop?x=1#top')).toBe('www.example.com')
    expect(normalizeDomainInput('http://user:pw@example.com:8080/')).toBe('example.com')
    expect(normalizeDomainInput('  example.com. ')).toBe('example.com')
    expect(normalizeDomainInput('')).toBe('')
  })
})

describe('connectPlan', () => {
  const ns = ['ns1.apsamo.com', 'ns2.apsamo.com']
  it('nameserver method on an apex: change nameservers at the registrar', () => {
    const p = connectPlan({ domain: 'example.com', method: 'nameserver', nameservers: ns, ips: ['203.0.113.5'] })
    expect(p.where).toBe('registrar')
    expect(p.nameservers).toEqual(ns)
    expect(p.records).toEqual([])
  })
  it('defaults to the nameserver method (the schema default)', () => {
    expect(connectPlan({ domain: 'example.com', nameservers: ns }).method).toBe('nameserver')
  })
  it('nameserver method on a subdomain: NS records named after the label', () => {
    const p = connectPlan({ domain: 'blog.example.com', method: 'nameserver', nameservers: ns })
    expect(p.where).toBe('dns-host')
    expect(p.records).toEqual([{ type: 'NS', name: 'blog', values: ns }])
  })
  it('manual method: A record at @ or the subdomain label, never www', () => {
    expect(connectPlan({ domain: 'example.com', method: 'manual', ips: ['203.0.113.5'] }).records).toEqual([
      { type: 'A', name: '@', values: ['203.0.113.5'] },
    ])
    expect(connectPlan({ domain: 'shop.example.com', method: 'manual', ips: ['203.0.113.5'] }).records).toEqual([
      { type: 'A', name: 'shop', values: ['203.0.113.5'] },
    ])
  })
  it('unknown server address: value is null (UI says ask support) and the TXT proof is offered', () => {
    const p = connectPlan({
      domain: 'shop.example.com',
      method: 'manual',
      ips: [],
      txtPrefix: '_apsamo-verify',
      verificationToken: 'tok',
    })
    expect(p.records[0]).toEqual({ type: 'A', name: 'shop', values: null })
    expect(p.records[1]).toEqual({ type: 'TXT', name: '_apsamo-verify.shop', values: ['tok'] })
    expect(UNKNOWN_SERVER_ADDRESS).toBe('Ask support for the server address')
  })
})

describe('site status with and without a domain', () => {
  it('a running site without a verified domain is "Waiting for domain", neutral, not Live', () => {
    const m = describeSiteStatus({ status: 'running', hasDomain: false })
    expect(m.label).toBe('Waiting for domain')
    expect(m.tone).toBe('neutral')
    expect(m.action).toBe('connect-domain')
  })
  it('with a domain (or unknown) it stays Live', () => {
    expect(describeSiteStatus({ status: 'running', hasDomain: true }).label).toBe('Live')
    expect(describeSiteStatus({ status: 'running' }).label).toBe('Live')
  })
  it('list card says when the last deploy failed', () => {
    const ago = () => '2m ago'
    expect(lastDeployLine({ status: 'failed', createdAt: 'x' }, ago)).toEqual({ text: 'Last deploy failed · 2m ago', failed: true })
    expect(lastDeployLine({ status: 'live', createdAt: 'x' }, ago)).toEqual({ text: 'Last deploy: 2m ago', failed: false })
    expect(lastDeployLine(null, ago)).toBeNull()
  })
})

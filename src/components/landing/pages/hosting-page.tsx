'use client'

import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import {
  Accordion, AccordionContent, AccordionItem, AccordionTrigger,
} from '@/components/ui/accordion'
import {
  ArrowRight, Server, GitBranch, Zap, Activity, RotateCcw, Lock, HardDrive, Network,
  Cloud, Cpu, Layers,
} from 'lucide-react'
import { PageHero, ScrollReveal, StaggerCard } from '../ui-helpers'
import { useAppStore } from '@/store/app-store'
import { HostingPlansSection } from '../plan-pricing'
import { useSiteContent, useServiceBySlug } from '../site-data-context'

const DEPLOY_FLOW = [
  { icon: GitBranch, title: 'Push to Git', desc: 'Connect your GitHub repo. Every push to main triggers a build.', color: 'from-indigo-400 to-indigo-500' },
  { icon: Cpu, title: 'Auto Build', desc: 'We detect your framework, install deps, and build in an isolated container.', color: 'from-indigo-500 to-indigo-600' },
  { icon: Cloud, title: 'Deploy', desc: 'The new version replaces the old one on your server once the build succeeds.', color: 'from-indigo-600 to-indigo-700' },
  { icon: Activity, title: 'Monitor', desc: 'Uptime checks tell you when the site stops responding, and when it recovers.', color: 'from-indigo-500 to-indigo-700' },
]

const FEATURES = [
  { icon: Lock, title: 'Automatic SSL', desc: 'Free Let\u2019s Encrypt certificates, auto-renewed and auto-installed. Never think about HTTPS again.' },
  { icon: RotateCcw, title: 'Instant Rollbacks', desc: 'Earlier deployments are kept. Bad push? Roll back to a previous one from the panel.' },
  { icon: Activity, title: 'Real-time Logs', desc: 'Follow build and runtime logs from the panel while they happen.' },
  { icon: Network, title: 'Custom Domains', desc: 'Connect your own domains. DNS and SSL are set up for you.' },
  { icon: HardDrive, title: 'Databases & Backups', desc: 'Create databases from the panel and take backups of your site and data.' },
  { icon: Zap, title: 'Cron Jobs', desc: 'Schedule recurring jobs for your site from the panel.' },
]

const FALLBACK_FAQS = [
  {
    q: 'Can I host any Dockerized app?',
    a: 'Yes. If it has a Dockerfile (or we auto-detect Node, Python, Go, Ruby, PHP), we can host it. Bring your compose file or use our templates.',
  },
  {
    q: 'Do you support custom domains?',
    a: 'Yes. Connect your own domain or register one with us; we issue the SSL certificate and set up the DNS records for you.',
  },
  {
    q: 'Is there an uptime guarantee?',
    a: 'There is no contractual uptime SLA. We monitor the platform and publish incidents and maintenance on our status page at /status.',
  },
  {
    q: 'Can I get more resources later?',
    a: 'Yes. You can move to a larger plan at any time. Resources are fixed per plan; there is no autoscaling.',
  },
]

interface HostingPageProps {
  onGetStarted: () => void
}

export function HostingPage({ onGetStarted }: HostingPageProps) {
  const { setPublicPage } = useAppStore()
  const { getContent } = useSiteContent()
  const service = useServiceBySlug('web-hosting')
  const faqs = service?.faqs?.length ? service.faqs : FALLBACK_FAQS
  return (
    <>
      <PageHero
        badge={getContent('svc.web-hosting.hero.badge')}
        title={getContent('svc.web-hosting.hero.title')}
        subtitle={getContent('svc.web-hosting.hero.subtitle')}
      />

      {/* Deploy flow */}
      <section className="py-24 bg-background">
        <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
          <ScrollReveal>
            <div className="text-center mb-16">
              <Badge variant="outline" className="mb-4 border-indigo-500/30 text-indigo-600 dark:text-indigo-400">Deploy Flow</Badge>
              <h2 className="text-3xl sm:text-4xl font-extrabold tracking-tight"><span className="text-gradient-brand">{getContent('svc.web-hosting.deploy.title')}</span></h2>
              <p className="mt-3 text-muted-foreground max-w-2xl mx-auto">Connect your repository and the panel builds and deploys it for you.</p>
            </div>
          </ScrollReveal>
          <div className="grid grid-cols-1 md:grid-cols-4 gap-6 relative">
            {DEPLOY_FLOW.map((step, i) => {
              const Icon = step.icon
              return (
                <StaggerCard key={step.title} index={i}>
                  <div className="relative">
                    {i < DEPLOY_FLOW.length - 1 && (
                      <div className="hidden md:block absolute top-8 start-[60%] w-full">
                        <ArrowRight className="size-5 text-indigo-400/60" />
                      </div>
                    )}
                    <Card className="relative z-10 border hover:border-indigo-500/40 hover:shadow-glow-indigo transition-all duration-500 h-full bg-card/80 backdrop-blur-sm text-center">
                      <CardContent className="p-6">
                        <div className={`mx-auto mb-4 flex size-16 items-center justify-center rounded-2xl bg-gradient-to-br ${step.color} text-white shadow-glow-indigo`}>
                          <Icon className="size-7" />
                        </div>
                        <div className="text-xs font-bold text-indigo-600 dark:text-indigo-400 mb-1">STEP {i + 1}</div>
                        <h3 className="text-lg font-bold mb-1.5">{step.title}</h3>
                        <p className="text-sm text-muted-foreground leading-relaxed">{step.desc}</p>
                      </CardContent>
                    </Card>
                  </div>
                </StaggerCard>
              )
            })}
          </div>
        </div>
      </section>

      {/* Features grid */}
      <section className="py-24 bg-muted/30">
        <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
          <ScrollReveal>
            <div className="text-center mb-14">
              <Badge variant="outline" className="mb-4 border-indigo-500/30 text-indigo-600 dark:text-indigo-400">Features</Badge>
              <h2 className="text-3xl sm:text-4xl font-extrabold tracking-tight"><span className="text-gradient-brand">{getContent('svc.web-hosting.features.title')}</span></h2>
              <p className="mt-3 text-muted-foreground max-w-2xl mx-auto">What you can use on our hosting plans. Limits differ per plan — see pricing below.</p>
            </div>
          </ScrollReveal>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
            {FEATURES.map((f, i) => {
              const Icon = f.icon
              return (
                <StaggerCard key={f.title} index={i}>
                  <Card className="group relative overflow-hidden border hover:border-indigo-500/40 hover:shadow-glow-indigo transition-all duration-500 h-full bg-card/80 backdrop-blur-sm">
                    <div className="absolute -top-12 -end-12 size-28 rounded-full bg-indigo-500/10 blur-3xl group-hover:bg-indigo-500/20 transition-all duration-500" />
                    <CardContent className="p-6 relative">
                      <div className="mb-4 flex size-12 items-center justify-center rounded-xl bg-gradient-to-br from-indigo-500 to-indigo-700 text-white shadow-glow-indigo group-hover:scale-110 transition-transform duration-500">
                        <Icon className="size-5" />
                      </div>
                      <h3 className="font-bold mb-1.5">{f.title}</h3>
                      <p className="text-sm text-muted-foreground leading-relaxed">{f.desc}</p>
                    </CardContent>
                  </Card>
                </StaggerCard>
              )
            })}
          </div>
        </div>
      </section>

      {/* Monitoring + status */}
      <section className="py-24 bg-background">
        <div className="mx-auto max-w-3xl px-4 sm:px-6 lg:px-8 text-center">
          <ScrollReveal>
            <Badge variant="outline" className="mb-4 border-indigo-500/30 text-indigo-600 dark:text-indigo-400">Monitoring</Badge>
            <h2 className="text-3xl sm:text-4xl font-extrabold tracking-tight mb-4"><span className="text-gradient-brand">{getContent('svc.web-hosting.edge.title')}</span></h2>
            <p className="text-muted-foreground leading-relaxed mb-6">
              Add an uptime monitor to your site and we alert you in the panel and by email when it stops responding, and again when it is back.
              Platform incidents and planned maintenance are published on our public status page.
            </p>
            <a href="/status" className="inline-flex items-center gap-2 rounded-md border px-5 h-11 text-sm font-medium hover:bg-muted transition-colors">
              <Activity className="size-4 text-indigo-500" />
              View system status
            </a>
          </ScrollReveal>
        </div>
      </section>

      {/* Pricing — rendered from the billing catalogue, never from hardcoded
          arrays or CMS copy, so the advertised price is the charged price. */}
      <section className="py-24 bg-muted/30">
        <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
          <ScrollReveal>
            <div className="text-center mb-10">
              <Badge variant="outline" className="mb-4 border-indigo-500/30 text-indigo-600 dark:text-indigo-400">Pricing</Badge>
              <h2 className="text-3xl sm:text-4xl font-extrabold tracking-tight"><span className="text-gradient-brand">{getContent('svc.web-hosting.pricing.title')}</span></h2>
              <p className="mt-3 text-muted-foreground">Start small and move to a larger plan when you need it.</p>
            </div>
          </ScrollReveal>
          <HostingPlansSection onGetStarted={() => onGetStarted()} />
        </div>
      </section>

      {/* FAQs */}
      <section className="py-24 bg-background">
        <div className="mx-auto max-w-3xl px-4 sm:px-6 lg:px-8">
          <ScrollReveal>
            <div className="text-center mb-10">
              <Badge variant="outline" className="mb-4 border-indigo-500/30 text-indigo-600 dark:text-indigo-400">FAQ</Badge>
              <h2 className="text-3xl font-extrabold tracking-tight">{getContent('svc.web-hosting.faq.title')}</h2>
            </div>
          </ScrollReveal>
          <Accordion type="single" collapsible className="w-full">
            {faqs.map((faq, i) => (
              <AccordionItem key={i} value={`item-${i}`}>
                <AccordionTrigger className="text-start">{faq.q}</AccordionTrigger>
                <AccordionContent className="text-muted-foreground">{faq.a}</AccordionContent>
              </AccordionItem>
            ))}
          </Accordion>
        </div>
      </section>

      {/* CTA */}
      <section className="relative overflow-hidden aurora-bg text-white grain-overlay" style={{ backgroundColor: '#1E1A47' }}>
        <div className="aurora-blob aurora-blob-1" style={{ top: '-10%', right: '10%', width: '450px', height: '450px', background: 'radial-gradient(circle, #706FD3 0%, transparent 70%)' }} />
        <div className="aurora-blob aurora-blob-2" style={{ bottom: '-15%', left: '5%', width: '420px', height: '420px', background: 'radial-gradient(circle, #8888FF 0%, transparent 70%)' }} />
        <div className="relative z-10 mx-auto max-w-3xl px-4 sm:px-6 lg:px-8 text-center py-24">
          <ScrollReveal>
            <h2 className="text-3xl sm:text-5xl font-extrabold tracking-tight mb-4"><span className="text-gradient-brand">{getContent('svc.web-hosting.cta.title')}</span></h2>
            <p className="text-zinc-300 text-lg mb-8 max-w-xl mx-auto">Create an account, pick a plan, and deploy your site from the panel.</p>
            <div className="flex flex-col sm:flex-row items-center justify-center gap-4">
              <Button size="lg" className="btn-shimmer bg-indigo-500 hover:bg-indigo-600 text-white px-10 h-12 border-0 shadow-glow-indigo hover:scale-105 transition-all" onClick={onGetStarted}>
                <Server className="size-4 me-2" />
                {getContent('svc.web-hosting.cta.button')}
                <ArrowRight className="size-4 ms-2" />
              </Button>
              <button onClick={() => setPublicPage({ page: 'services' })} className="inline-flex items-center justify-center gap-2 h-12 px-8 rounded-md glass text-white hover:bg-white/10 transition-all">
                <Layers className="size-4 text-indigo-300" />
                View All Services
              </button>
            </div>
          </ScrollReveal>
        </div>
      </section>
    </>
  )
}

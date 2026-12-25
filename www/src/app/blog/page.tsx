import type { Metadata } from "next";
import Link from "next/link";
import { FadeInUp } from "@/components/animations/FadeInUp";
import { Cover } from "@/components/blog/Cover";
import { Footer } from "@/components/layout/Footer";
import { Rail } from "@/components/layout/Rail";
import { TwoLineHeading } from "@/components/sections/primitives";
import { getArt } from "@/content/blog-art";
import { formatDate, getAllPosts } from "@/lib/blog";
import { COMPANY_NAME, HOME_PREVIEW, OPEN_GRAPH, SITE_URL } from "@/lib/constants";

const TITLE = "Blog | Savvy";
const DESCRIPTION =
  "Notes on preparing for calls, meeting-recording consent, bot-free and real-time meeting assistants, choosing a transcription provider, and how Savvy decides when to speak.";

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  alternates: { canonical: "/blog/" },
  openGraph: {
    ...OPEN_GRAPH,
    title: TITLE,
    description: DESCRIPTION,
    url: `${SITE_URL}/blog/`,
    images: HOME_PREVIEW,
  },
};

export default function BlogIndex() {
  const posts = getAllPosts();
  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "Blog",
    name: "Savvy blog",
    url: `${SITE_URL}/blog/`,
    description: DESCRIPTION,
    publisher: { "@type": "Organization", name: COMPANY_NAME },
    blogPost: posts.map((post) => ({
      "@type": "BlogPosting",
      headline: post.title,
      description: post.description,
      datePublished: post.date,
      url: `${SITE_URL}/blog/${post.slug}/`,
    })),
  };

  return (
    <>
      <script
        type="application/ld+json"
        // biome-ignore lint/security/noDangerouslySetInnerHtml: static JSON-LD, no user input
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
      />
      <Rail active="/blog" />
      <main id="main" tabIndex={-1} className="overflow-x-clip">
        <section className="py-20 lg:py-28">
          <div className="page-column">
            <FadeInUp>
              <TwoLineHeading as="h1" line1="Blog" line2="Notes from building Savvy" />
            </FadeInUp>
            <FadeInUp delay={0.1}>
              <ul className="mt-14 grid gap-x-8 gap-y-14 md:grid-cols-2">
                {posts.map((post) => (
                  <li key={post.slug}>
                    <Link href={`/blog/${post.slug}/`} className="group block">
                      <div className="transition-opacity group-hover:opacity-90">
                        <Cover art={getArt(post.slug)} compact />
                      </div>
                      <p className="mt-5 font-mono text-[11px] uppercase tracking-wider text-muted">
                        <time dateTime={post.date}>{formatDate(post.date)}</time>
                        {" · "}
                        {post.readingMinutes} min read
                      </p>
                      <h2 className="mt-2 text-lg font-medium leading-snug tracking-tight transition-colors group-hover:text-foreground/70">
                        {post.title}
                      </h2>
                      <p className="mt-2 text-sm leading-relaxed text-muted">{post.description}</p>
                    </Link>
                  </li>
                ))}
              </ul>
            </FadeInUp>
          </div>
        </section>
      </main>
      <Footer />
    </>
  );
}

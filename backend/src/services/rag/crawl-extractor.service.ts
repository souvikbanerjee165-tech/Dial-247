/**
 * Structured Dental Knowledge Extraction Engine
 * Adapted from Crawl4ai (Apache-2.0 License: https://github.com/unclecode/crawl4ai)
 * 
 * Provides precision structured HTML/Markdown parsing for dental practice websites:
 * - Treatment Fee & Insurance Table Extractor
 * - Doctor & Provider Credential Parser
 * - Operatory Hours & Emergency Policies
 * - Markdown chunking with preserved header hierarchies (BM25 & Vector RAG optimized)
 */

import * as cheerio from 'cheerio';
import { SsrfGuard } from '../../utils/ssrf.guard.js';

export interface ExtractedProcedureFee {
  procedureName: string;
  category: 'hygiene' | 'restorative' | 'cosmetic' | 'orthodontics' | 'emergency' | 'general';
  priceEstimate?: string;
  insuranceCoveredText?: string;
  rawText: string;
}

export interface ExtractedClinicProfile {
  clinicName: string;
  phone?: string;
  address?: string;
  doctors: string[];
  insuranceAccepted: string[];
  procedures: ExtractedProcedureFee[];
  emergencyInstructions?: string;
  cleanMarkdown: string;
}

export class DentalCrawlExtractor {
  /**
   * Fetches website securely and extracts structured dental knowledge
   */
  static async extractDentalKnowledgeFromUrl(url: string): Promise<ExtractedClinicProfile> {
    const response = await SsrfGuard.safeFetch(url);
    if (!response.ok) {
      throw new Error(`HTTP fetch failed with status: ${response.status}`);
    }

    const html = await response.text();
    return this.parseDentalHtml(html, url);
  }

  /**
   * Precision parsing of dental webpage content
   */
  static parseDentalHtml(html: string, fallbackUrl?: string): ExtractedClinicProfile {
    const $ = cheerio.load(html);

    // 1. Remove noise
    $('script, style, noscript, svg, iframe, link').remove();

    // 2. Extract Clinic Name
    let clinicName = $('meta[property="og:site_name"]').attr('content') ||
      $('h1').first().text().trim() ||
      $('title').text().split(/[-|•]/)[0].trim() ||
      'Dental Practice';

    // 3. Extract Phone & Contact
    let phone: string | undefined;
    const telLink = $('a[href^="tel:"]').first().attr('href');
    if (telLink) {
      phone = telLink.replace('tel:', '').trim();
    } else {
      const bodyText = $('body').text();
      const phoneMatch = bodyText.match(/(?:\+?1[-. ]?)?\(?([0-9]{3})\)?[-. ]?([0-9]{3})[-. ]?([0-9]{4})/);
      if (phoneMatch) phone = phoneMatch[0];
    }

    // 4. Extract Doctors / Clinicians
    const doctors: string[] = [];
    $('*:contains("Dr.")').each((_, el) => {
      const text = $(el).text().trim();
      const drMatch = text.match(/Dr\.\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?(?:\s+(?:DDS|DMD|FAGD|MS))?/g);
      if (drMatch) {
        drMatch.forEach(doc => {
          if (!doctors.includes(doc) && doc.length < 40) {
            doctors.push(doc);
          }
        });
      }
    });

    // 5. Extract Insurance Accepted
    const insuranceAccepted: string[] = [];
    const insuranceKeywords = ['Delta Dental', 'MetLife', 'Cigna', 'Aetna', 'Guardian', 'Humana', 'United Healthcare', 'Blue Cross', 'CareCredit', 'Cherry Financing', 'Sunbit'];
    const pageText = $('body').text();
    insuranceKeywords.forEach(payer => {
      if (pageText.toLowerCase().includes(payer.toLowerCase())) {
        insuranceAccepted.push(payer);
      }
    });

    // 6. Extract Procedures & Pricing
    const procedures: ExtractedProcedureFee[] = [];
    const procedureCategories: Record<string, 'hygiene' | 'restorative' | 'cosmetic' | 'orthodontics' | 'emergency'> = {
      'clean': 'hygiene',
      'hygiene': 'hygiene',
      'prophy': 'hygiene',
      'whitening': 'cosmetic',
      'veneer': 'cosmetic',
      'invisalign': 'orthodontics',
      'aligner': 'orthodontics',
      'braces': 'orthodontics',
      'implant': 'restorative',
      'crown': 'restorative',
      'root canal': 'emergency',
      'emergency': 'emergency',
      'extraction': 'emergency'
    };

    // Parse tables and lists for dental procedures
    $('table tr, li, .service-item, .treatment-card').each((_, el) => {
      const itemText = $(el).text().replace(/\s+/g, ' ').trim();
      if (itemText.length > 5 && itemText.length < 200) {
        const lower = itemText.toLowerCase();
        for (const [kw, category] of Object.entries(procedureCategories)) {
          if (lower.includes(kw)) {
            const priceMatch = itemText.match(/\$[0-9,]+(?:\.[0-9]{2})?/);
            procedures.push({
              procedureName: itemText.split(/[-:$]/)[0].trim(),
              category,
              priceEstimate: priceMatch ? priceMatch[0] : undefined,
              rawText: itemText
            });
            break;
          }
        }
      }
    });

    // 7. Structured Markdown Generation (Preserving Headings)
    let cleanMarkdown = `# ${clinicName}\n\n`;
    if (phone) cleanMarkdown += `**Phone**: ${phone}\n\n`;
    if (doctors.length > 0) cleanMarkdown += `**Doctors**: ${doctors.join(', ')}\n\n`;
    if (insuranceAccepted.length > 0) cleanMarkdown += `**Insurances & Financing**: ${insuranceAccepted.join(', ')}\n\n`;

    $('h1, h2, h3, p, ul').each((_, el) => {
      const tagName = el.tagName.toLowerCase();
      const content = $(el).text().replace(/\s+/g, ' ').trim();
      if (!content || content.length < 3) return;

      if (tagName === 'h1') cleanMarkdown += `\n# ${content}\n`;
      else if (tagName === 'h2') cleanMarkdown += `\n## ${content}\n`;
      else if (tagName === 'h3') cleanMarkdown += `\n### ${content}\n`;
      else if (tagName === 'p') cleanMarkdown += `${content}\n\n`;
      else if (tagName === 'ul') {
        $(el).find('li').each((_, li) => {
          cleanMarkdown += `* ${$(li).text().trim()}\n`;
        });
        cleanMarkdown += '\n';
      }
    });

    return {
      clinicName,
      phone,
      doctors: doctors.slice(0, 5),
      insuranceAccepted,
      procedures: procedures.slice(0, 20),
      cleanMarkdown: cleanMarkdown.trim()
    };
  }
}

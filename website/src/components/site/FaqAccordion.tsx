import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";

export interface FaqItem {
  question: string;
  /** Page-authored markup (inline <code>, <strong>…); trusted strings. */
  html: string;
}

/**
 * The two FAQ blocks (index "fine print", docs "troubleshooting").
 * Hydrates with client:visible; questions are the display face at title size,
 * answers keep the muted prose voice.
 */
export default function FaqAccordion({ items }: { items: FaqItem[] }) {
  return (
    <div className="faq">
      <Accordion type="single" collapsible>
        {items.map((item, i) => (
          <AccordionItem key={i} value={`faq-${i}`} className="border-rule">
            <AccordionTrigger className="py-4 text-left font-display text-sm font-medium tracking-[-0.02em] text-ink hover:text-signal data-[state=open]:text-signal">
              <span className="min-w-0 flex-1 text-left">{item.question}</span>
            </AccordionTrigger>
            <AccordionContent>
              <div
                className="max-w-[68ch] text-sm leading-[1.7] text-dim [&_p]:text-dim [&_strong]:font-medium [&_strong]:text-ink"
                dangerouslySetInnerHTML={{ __html: item.html }}
              />
            </AccordionContent>
          </AccordionItem>
        ))}
      </Accordion>
    </div>
  );
}

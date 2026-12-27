import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";

export interface FaqItem {
  question: string;
  html: string;
}

/** Ruled disclosure rows in Familjen Grotesk over IBM Plex Sans. */
export default function FaqAccordion({ items }: { items: FaqItem[] }) {
  return (
    <div className="faq">
      <Accordion type="single" collapsible>
        {items.map((item, i) => (
          <AccordionItem key={i} value={`faq-${i}`} className="border-rule">
            <AccordionTrigger className="cursor-pointer py-5 text-left font-display text-lg font-medium tracking-[-0.02em] text-ink hover:text-signal hover:no-underline data-[state=open]:text-signal">
              <span className="min-w-0 flex-1 text-left">{item.question}</span>
            </AccordionTrigger>
            <AccordionContent>
              <div
                className="max-w-[66ch] pb-4 text-base leading-[1.68] text-ink-2 [&_p]:text-ink-2 [&_strong]:font-medium [&_strong]:text-ink"
                dangerouslySetInnerHTML={{ __html: item.html }}
              />
            </AccordionContent>
          </AccordionItem>
        ))}
      </Accordion>
    </div>
  );
}

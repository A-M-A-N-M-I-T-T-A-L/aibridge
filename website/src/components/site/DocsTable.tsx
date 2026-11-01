import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

interface Props {
  caption: string;
  /** [first column label, second column label] */
  head: [string, string];
  /**
   * `name` renders as a plain-text mono cell (`<provider>` stays literal),
   * `html` cells are trusted page-authored markup (inline <code> etc).
   */
  rows: { name: string; html: string }[];
}

/** Static reference table for the docs page (rendered by Astro, no hydration). */
export default function DocsTable({ caption, head, rows }: Props) {
  return (
    <Table className="text-sm">
      <TableCaption className="px-3.5 pt-3 pb-1 text-left text-sm text-dim">
        {caption}
      </TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead className="cell-wide h-10 px-3.5 text-sm text-dim">{head[0]}</TableHead>
          <TableHead className="cell-wide h-10 px-3.5 text-sm text-dim">{head[1]}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow key={row.name} className="align-top">
            <TableCell className="p-name align-top whitespace-normal px-3.5 py-3 text-sm font-medium text-ink">
              {row.name}
              <span
                className="cell-detail leading-[1.65] text-dim"
                dangerouslySetInnerHTML={{ __html: row.html }}
              />
            </TableCell>
            <td
              className="cell-wide align-top px-3.5 py-3 leading-[1.65] text-dim whitespace-normal"
              dangerouslySetInnerHTML={{ __html: row.html }}
            />
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

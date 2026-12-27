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
  head: [string, string];
  rows: { name: string; html: string }[];
}

/** Static Cobalt ruled reference table for docs. */
export default function DocsTable({ caption, head, rows }: Props) {
  return (
    <Table className="text-sm">
      <TableCaption className="px-3.5 pt-4 pb-1 text-left text-sm text-dim">
        {caption}
      </TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead className="cell-wide h-11 px-3.5">{head[0]}</TableHead>
          <TableHead className="cell-wide h-11 px-3.5">{head[1]}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow key={row.name} className="align-top">
            <TableCell className="align-top whitespace-normal px-3.5 py-3.5 cell-mono font-normal text-ink md:w-[17rem]">
              {row.name}
              <span
                className="cell-detail font-sans leading-[1.65] text-ink-2"
                dangerouslySetInnerHTML={{ __html: row.html }}
              />
            </TableCell>
            <td
              className="cell-wide align-top px-3.5 py-3.5 text-sm leading-[1.65] text-ink-2 whitespace-normal"
              dangerouslySetInnerHTML={{ __html: row.html }}
            />
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

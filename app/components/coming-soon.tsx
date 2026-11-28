export function ComingSoon({ title, text }: { title: string; text: string }) {
  return <>
    <div className="page-heading"><div><h1>{title}</h1><p className="subheading">{text}</p></div></div>
    <section className="panel coming-soon"><strong>Coming soon</strong><p>This part of Obsy is on its way.</p></section>
  </>;
}

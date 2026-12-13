import './styles.css';

export const metadata = {
  title:'Разредник',
  description:'школски дневник отвореног кода',
  manifest:'/manifest.webmanifest',
  icons:{ icon:[{url:'/favicon.ico'},{url:'/mark.svg',type:'image/svg+xml'}],apple:'/icon-192.png' },
};

export default function Layout({ children }) {
  return <html lang="sr"><body>
    <div className="demo" id="demo-ribbon" role="region" aria-label="DEMO">DEMO · Измишљени подаци</div>
    {children}
  </body></html>;
}

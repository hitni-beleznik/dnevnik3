'use client';
import { useEffect,useRef,useState } from 'react';

const home = { view:'home' };

export function useNavigation() {
  const [route,setRoute] = useState(home);
  const routes = useRef(new Map());
  const current = useRef();
  const nextId = useRef(0);

  useEffect(() => {
    function restore(event) {
      const id = event.state?.registerRoute;
      // These entries all use the same URL. Restore our local screen without
      // asking the framework router to reload the static export.
      if (routes.current.has(id)) event.stopImmediatePropagation();
      current.current = id;
      setRoute(routes.current.get(current.current)?.route ?? home);
    }
    window.addEventListener('popstate',restore,true);
    return () => window.removeEventListener('popstate',restore,true);
  },[]);

  function navigate(next,{ replace = false,reset = false } = {}) {
    const id = ++nextId.current;
    const previous = replace ? routes.current.get(current.current)?.previous : current.current;
    if (reset) routes.current.clear();
    routes.current.set(id,{ route:next,previous });
    history[replace ? 'replaceState' : 'pushState']({ ...history.state,registerRoute:id },'');
    current.current = id;
    setRoute(next);
  }

  function back(fallback) {
    const previous = routes.current.get(current.current)?.previous;
    if (routes.current.has(previous)) history.back();
    else navigate(fallback,{ replace:true });
  }

  return { route,navigate,back };
}

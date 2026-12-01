// The setup reveal and neighborhood map share tile buildings and road-bound particles.
(() => {
  'use strict';
  const PARTICLES_PHONE = 900, PARTICLES_WIDE = 1500; // bounded GPU point counts; one static buffer per scene.
  const WIND_PHONE = 100, WIND_WIDE = 180; // sparse airflow cues; the warm exhaust is the primary moving material.
  const WIND_WIDTH_PHONE_PX = 1.8, WIND_WIDTH_WIDE_PX = 2; // CSS px before feathering; supporting wind stays softer than road matter.
  const WIND_SEED = 9173; // stable scatter on replay; independent positions/ages avoid visible rows over water.
  const WIND_BOX_M = 2600, WIND_TRAVEL_M = 540, WIND_LENGTH_M = 32; // illustrative streak coverage and travel, not measured speed.
  const PHONE_PX = 600;
  const VISUAL_SPEED_MPS = 90; // illustrative travel, deliberately faster than real wind; never a pollution measurement.
  const LIFT_M = 18, START_HEIGHT_M = 3; // restrained visual lift keeps drifting exhaust near its road origin; not an exposure-height model.
  const PREPARE_MS = 8000; // bounded cold-tile preparation; the saved result never depends on it.
  const BUILDINGS_MAX = 6000; // retain a bounded set of real footprints across camera zoom/LOD changes.
  const BUILDING_OPACITY = .47; // keep the street-level field visible through real tower silhouettes.
  const HAZE_SHARE = .18, HAZE_PX = 48, HAZE_ALPHA = .2; // soft warm puffs among finer soot, matching the sky's exhaust material.
  const GRAIN_PX = 4, GRAIN_ALPHA = .82; // CSS-pixel diameter before feathering; individual warm grains remain legible on phones.
  const SOOT_INK_SHARE = .28; // finer soot takes a little theme ink, as in the sky, while haze keeps the warm plume hue.
  const SETTLED_KEEP_SHARE = 1 / 3; // retain roughly one third of the motes in the quieter final map.
  const WIND_ALPHA = .16, SETTLED_ALPHA = .58, SETTLED_SPEED = .45; // supporting wind and the slower, quieter result drift.
  const PARTICLE_SPREAD_M = 36, NEAR_SPREAD_M = 100; // lateral visual scatter, clipped to the original plume image.
  const AMBIENT_FRAME_MS = 1000 / 30; // cap the result's redraw requests at 30 Hz; no work while hidden/offscreen.
  const MASK_PX = 512, MASK_STEPS = 24, MASK_FEATHER = .045; // a static arrival mask; only its reveal threshold changes per frame.
  const METRES_PER_DEG = 111100; // neighborhood mask projection, matching the existing flat plume's approximation.
  const FRAME_MS = 1000, AIR_FADE = .12, GROW_END = .42, SETTLE_START = .64; // grow from the road, hold, then return flat.
  const clamp = value => Math.max(0, Math.min(1, value));
  const ease = value => { const t = clamp(value); return t < .5 ? 4*t*t*t : 1-Math.pow(-2*t+2,3)/2; };
  const mix = (a,b,t) => a+(b-a)*t;
  const CAM = [
    {zoom:13,pitch:0,bearing:0,buildings:0,air:0},
    {zoom:14.15,pitch:56,bearing:-25,buildings:1,air:0},
    {zoom:13,pitch:0,bearing:0,buildings:0,air:0}
  ];
  // MapLibre's Mercator camera uses a vertical field of view of 2 atan(1/3).
  // Fit the selected dot and source at their actual pitched screen positions, including the nearer foreground.
  const CAMERA_DISTANCE = 1.5, TILE_PX = 512, INSPECT_PAD = 42;
  function inspectionZoom(center, points, width, height, pitch=CAM[1].pitch, bearing=CAM[1].bearing) {
    if (!points.length || !width || !height) return CAM[1].zoom;
    const radians=Math.PI/180, angle=bearing*radians, tilt=pitch*radians;
    const mercator=lat=>Math.log(Math.tan(Math.PI/4+lat*radians/2))/(2*Math.PI);
    const camera=height*CAMERA_DISTANCE;
    let zoom=CAM[1].zoom;
    for(const [lon,lat] of points) {
      const dx=(lon-center[0])/360,dy=mercator(center[1])-mercator(lat);
      const x=dx*Math.cos(angle)+dy*Math.sin(angle),y=dy*Math.cos(angle)-dx*Math.sin(angle);
      for(const [extent,half] of [[Math.abs(x),width/2-INSPECT_PAD],[Math.abs(y)*Math.cos(tilt),height/2-INSPECT_PAD]]) {
        const span=extent/Math.max(1,half)+y*Math.sin(tilt)/camera;
        if(span>0) zoom=Math.min(zoom,Math.log2(1/(TILE_PX*span)));
      }
    }
    return zoom;
  }
  function frame(phase, progress, flatZoom = CAM[0].zoom, zoom3D = CAM[1].zoom) {
    const inspect={...CAM[1],zoom:zoom3D};
    let a, b, t;
    if (phase===0) { a={...CAM[0],zoom:flatZoom};b=inspect;t=ease(progress); }
    else if (phase===1) { a=inspect;b=inspect;t=0; }
    else if (progress<SETTLE_START) { a=inspect;b={...inspect,air:1};t=ease(progress/AIR_FADE); }
    else { a={...inspect,air:1};b={...CAM[2],zoom:flatZoom};t=ease((progress-SETTLE_START)/(1-SETTLE_START)); }
    return Object.fromEntries(Object.keys(a).map(key=>[key,mix(a[key],b[key],t)]));
  }

  function emissions(sources, wind, count) {
    if (!Number.isFinite(wind)) return [];
    const segments=[];
    let total=0;
    for (const source of sources) {
      if (!source.on || !source.kind || !(source.reach_m>0)) continue;
      for (const line of source.lines) for (let i=1;i<line.length;i++) {
        const a=line[i-1],b=line[i],latitude=(a[1]+b[1])/2;
        const length=Math.hypot((b[0]-a[0])*Math.cos(latitude*Math.PI/180),b[1]-a[1]);
        if (!length) continue;
        total+=length;segments.push({a,b,end:total,length,source});
      }
    }
    if (!total) return [];
    const out=[];let index=0;
    for(let i=0;i<count;i++) {
      const distance=(i+.5)/count*total;
      while(segments[index].end<distance) index++;
      const segment=segments[index],t=(distance-segment.end+segment.length)/segment.length;
      out.push({lon:mix(segment.a[0],segment.b[0],t),lat:mix(segment.a[1],segment.b[1],t),
        seed:(i*.61803398875)%1,reach:segment.source.reach_m,kind:segment.source.kind});
    }
    return out;
  }
  function particle(point, wind, seconds) {
    const age=(seconds*VISUAL_SPEED_MPS/point.reach+point.seed)%1;
    const travel=point.kind==='near'?0:age*point.reach,angle=(wind+180)*Math.PI/180;
    return {east:Math.sin(angle)*travel,north:Math.cos(angle)*travel,
      height:START_HEIGHT_M+Math.sin(age*Math.PI)*LIFT_M*(.4+point.seed*.6),age};
  }

  function illustrativeScenario(home, sources) {
    const coordinate=point=>Array.isArray(point)&&point.length>=2&&Number.isFinite(point[0])&&Number.isFinite(point[1])
      &&Math.abs(point[0])<=540&&Math.abs(point[1])<90;
    if(!coordinate(home)||Math.abs(home[0])>180||!Array.isArray(sources))return null;
    const eastScale=METRES_PER_DEG*Math.cos(home[1]*Math.PI/180);
    const project=point=>{
      let longitude=point[0]-home[0];
      if(Math.abs(longitude)>180)longitude-=360*Math.round(longitude/360);
      return [longitude*eastScale,(point[1]-home[1])*METRES_PER_DEG];
    };
    let chosen=null;
    for(const [index,source] of sources.entries()) {
      if(!source||source.on!==true||typeof source.name!=='string'||!source.name.trim()||!Array.isArray(source.lines))continue;
      const {mode,reach_m:reach}=source.illustration||{};
      if((mode!=='day'&&mode!=='calm')||!Number.isFinite(reach)||reach<=0)continue;
      let nearest=null;
      for(const line of source.lines) {
        if(!Array.isArray(line))continue;
        for(let i=1;i<line.length;i++) {
          if(!coordinate(line[i-1])||!coordinate(line[i]))continue;
          const a=project(line[i-1]),b=project(line[i]),dx=b[0]-a[0],dy=b[1]-a[1],length=dx*dx+dy*dy;
          if(!length)continue;
          const t=clamp(-(a[0]*dx+a[1]*dy)/length),x=a[0]+t*dx,y=a[1]+t*dy,distance=Math.hypot(x,y);
          if(!nearest||distance<nearest.distance)nearest={index,x,y,distance,mode,reach};
        }
      }
      // Equal distances keep the saved order. This picks one example, not a risk ranking.
      if(nearest&&nearest.distance<=reach&&(!chosen||nearest.distance<chosen.distance))chosen=nearest;
    }
    // A point exactly on its nearest road has no unique FROM direction: leave the example nondirectional.
    if(!chosen?.distance)return null;
    return {wind:(Math.atan2(chosen.x,chosen.y)*180/Math.PI+360)%360,sourceIndex:chosen.index,distance_m:chosen.distance,
      mode:chosen.mode,reach_m:chosen.reach,
      // Illustration tints only, never current-wind, traffic or advice flags.
      roads:[{index:chosen.index,reach_m:chosen.reach,reaching:true,toward_home:true}]};
  }

  function shaderProgram(gl, vertex, fragment) {
    const program=gl.createProgram();let vs,fs;
    const compile=(type,source)=>{const s=gl.createShader(type);gl.shaderSource(s,source);gl.compileShader(s);
      if(!gl.getShaderParameter(s,gl.COMPILE_STATUS)){const why=gl.getShaderInfoLog(s);gl.deleteShader(s);throw Error(why);}return s;};
    try {vs=compile(gl.VERTEX_SHADER,vertex);fs=compile(gl.FRAGMENT_SHADER,fragment);
      gl.attachShader(program,vs);gl.attachShader(program,fs);gl.linkProgram(program);
      if(!gl.getProgramParameter(program,gl.LINK_STATUS))throw Error(gl.getProgramInfoLog(program));
      return program;
    } catch(error){gl.deleteProgram(program);throw error;}
    finally{if(vs)gl.deleteShader(vs);if(fs)gl.deleteShader(fs);}
  }

  function windRandom() {
    let seed=WIND_SEED;
    // Mulberry32: independent uniform samples, with deterministic replay and no per-frame allocation.
    return ()=>{let n=seed+=0x6D2B79F5;n=Math.imul(n^n>>>15,n|1);
      n^=n+Math.imul(n^n>>>7,n|61);return ((n^n>>>14)>>>0)/2**32;};
  }

  function arrivalMask(scene, corners) {
    const canvas=Object.assign(document.createElement('canvas'),{width:MASK_PX,height:MASK_PX}),ctx=canvas.getContext('2d');
    const [[w,n],[e],,[,s]]=corners,kLat=1/METRES_PER_DEG,kLon=kLat/Math.cos((n+s)/2*Math.PI/180);
    const angle=(scene.wind+180)*Math.PI/180;
    const px=([lon,lat])=>[(lon-w)/(e-w)*MASK_PX,(n-lat)/(n-s)*MASK_PX];
    ctx.fillStyle='#fff';ctx.fillRect(0,0,MASK_PX,MASK_PX);ctx.globalCompositeOperation='darken';
    ctx.lineCap=ctx.lineJoin='round';
    for(const source of scene.sources) {
      if(!source.on || !source.kind || !(source.extent_m>0))continue;
      for(let step=1;step<=MASK_STEPS;step++) {
        const distance=source.extent_m*step/MASK_STEPS,shade=Math.round(255*step/MASK_STEPS);
        ctx.fillStyle=ctx.strokeStyle=`rgb(${shade} ${shade} ${shade})`;
        ctx.lineWidth=source.kind==='near'?2*distance*kLat/(n-s)*MASK_PX:2;
        for(const line of source.lines) {
          const points=source.kind==='near'?line:[...line,...line.map(([lon,lat])=>[
            lon+Math.sin(angle)*distance*kLon,lat+Math.cos(angle)*distance*kLat]).reverse()];
          ctx.beginPath();points.map(px).forEach(([x,y],i)=>i?ctx.lineTo(x,y):ctx.moveTo(x,y));
          if(source.kind!=='near'){ctx.closePath();ctx.fill();}ctx.stroke();
        }
      }
    }
    return canvas;
  }

  function create(map, input) {
    const flatPose=()=>({...CAM[2],zoom:input.flatZoom?.()??CAM[2].zoom});
    const inspectPose=()=>({...CAM[1],zoom:input.inspectionZoom?.()??CAM[1].zoom});
    let dashboardFlat=null,viewEnd=null;
    let raf=null,version=0,layer=null,field=null,fieldKey='',buildingScale=-1,active=false,held=null,preparing=null,airKey='';
    let settled=false,paused=false,inView=true,destroyed=false,ambientTime=0,viewDone=null,viewTarget=null,listening=false;
    const reduced=matchMedia('(prefers-reduced-motion: reduce)');
    const visible=()=>!destroyed&&!document.hidden&&inView&&!reduced.matches;
    const observer=typeof IntersectionObserver==='undefined'?null:new IntersectionObserver(entries=>{
      inView=entries[0]?.isIntersecting!==false; visibilityChange();
    });
    function listen(){if(listening)return;listening=true;destroyed=false;
      observer?.observe(map.getContainer());document.addEventListener('visibilitychange',visibilityChange);
      reduced.addEventListener?.('change',motionChange);}
    function unlisten(){listening=false;observer?.disconnect();document.removeEventListener('visibilitychange',visibilityChange);
      reduced.removeEventListener?.('change',motionChange);}
    listen();
    function install() {
      if (!map.getLayer('setup-buildings')) {
        // Keep the current scale on later toggles so the existing height lowers smoothly.
        buildingScale=-1;
        const base=(map.getStyle()?.layers||[]).find(row=>row['source-layer']==='building');
        if (base) map.addLayer({id:'setup-buildings',type:'fill-extrusion',source:base.source,'source-layer':'building',
          filter:['!=',['get','hide_3d'],true],layout:{visibility:'none'},paint:{
            'fill-extrusion-color':input.buildingColor(),
            'fill-extrusion-height':0,'fill-extrusion-base':0,'fill-extrusion-opacity':BUILDING_OPACITY,
            'fill-extrusion-vertical-gradient':true}},'bqe-case');
      }
    }
    function buildField() {
      const image=input.plume?.(),scene=input.air(),key=JSON.stringify([image?.signature,scene]);
      if(field && map.getLayer(field.id) && fieldKey===key)return;
      if(field && map.getLayer(field.id))map.removeLayer(field.id);
      field=null;fieldKey=key;
      if(!image || !Number.isFinite(scene.wind) || !scene.sources.some(s=>s.on&&s.kind&&s.lines.length))return;
      const mask=arrivalMask(scene,image.corners),origin=maplibregl.MercatorCoordinate.fromLngLat(input.center());
      const vertices=[],uv=[[0,0],[1,0],[1,1],[0,1]];
      for(const i of [0,1,2,0,2,3]){const p=maplibregl.MercatorCoordinate.fromLngLat(image.corners[i]);vertices.push(p.x-origin.x,p.y-origin.y,...uv[i]);}
      field={id:'setup-exhaust-field',type:'custom',renderingMode:'2d',reveal:0,
        onAdd(_,gl){
          this.gl=gl;this.textures=[];
          const modern=typeof WebGL2RenderingContext!=='undefined'&&gl instanceof WebGL2RenderingContext;
          const head=modern?'#version 300 es\n':'',attribute=modern?'in':'attribute',varyOut=modern?'out':'varying',varyIn=modern?'in':'varying',sample=modern?'texture':'texture2D';
          this.program=shaderProgram(gl,`${head}precision highp float;${attribute} vec4 a_pos;uniform mat4 u_matrix;uniform vec2 u_origin;${varyOut} vec2 v_uv;
            void main(){v_uv=a_pos.zw;gl_Position=u_matrix*vec4(u_origin+a_pos.xy,0.0,1.0);}`,
            `${head}precision mediump float;${varyIn} vec2 v_uv;uniform sampler2D u_image;uniform sampler2D u_mask;uniform float u_reveal;${modern?'out vec4 outColor;':''}
            void main(){float arrival=${sample}(u_mask,v_uv).r;float visible=1.0-smoothstep(u_reveal-${MASK_FEATHER},u_reveal+${MASK_FEATHER},arrival);
              visible=mix(visible,1.0,smoothstep(.9,1.0,u_reveal));${modern?'outColor':'gl_FragColor'}=${sample}(u_image,v_uv)*visible;}`);
          this.buffer=gl.createBuffer();gl.bindBuffer(gl.ARRAY_BUFFER,this.buffer);gl.bufferData(gl.ARRAY_BUFFER,new Float32Array(vertices),gl.STATIC_DRAW);
          this.pos=gl.getAttribLocation(this.program,'a_pos');
          this.uniforms=Object.fromEntries(['matrix','origin','image','mask','reveal'].map(n=>[n,gl.getUniformLocation(this.program,'u_'+n)]));
          const premultiply=gl.getParameter(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL),flip=gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL);
          try {gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,true);gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,false);
            for(const source of [image.image,mask]){const texture=gl.createTexture();this.textures.push(texture);gl.bindTexture(gl.TEXTURE_2D,texture);
              gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
              gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
              gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,source);}
          } finally{gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,premultiply);gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,flip);}
        },
        render(gl,matrix){if(!this.program||!this.reveal)return;gl.useProgram(this.program);gl.bindBuffer(gl.ARRAY_BUFFER,this.buffer);
          gl.enableVertexAttribArray(this.pos);gl.vertexAttribPointer(this.pos,4,gl.FLOAT,false,16,0);
          const u=this.uniforms;gl.uniformMatrix4fv(u.matrix,false,matrix);gl.uniform2f(u.origin,origin.x,origin.y);gl.uniform1f(u.reveal,this.reveal);
          this.textures.forEach((texture,i)=>{gl.activeTexture(gl.TEXTURE0+i);gl.bindTexture(gl.TEXTURE_2D,texture);});
          gl.uniform1i(u.image,0);gl.uniform1i(u.mask,1);gl.enable(gl.BLEND);gl.blendFunc(gl.ONE,gl.ONE_MINUS_SRC_ALPHA);gl.depthMask(false);
          gl.drawArrays(gl.TRIANGLES,0,6);
        },
        onRemove(_,gl){for(const texture of this.textures||[])gl.deleteTexture(texture);if(this.buffer)gl.deleteBuffer(this.buffer);if(this.program)gl.deleteProgram(this.program);this.textures=[];this.buffer=null;this.program=null;}
      };
      const before=layer&&map.getLayer(layer.id)?layer.id:map.getLayer('setup-buildings')?'setup-buildings':'bqe-case';
      try{map.addLayer(field,before);}
      catch(_){if(map.getLayer(field.id))map.removeLayer(field.id);else if(field.gl)field.onRemove(map,field.gl);field=null;}
    }
    function buildParticles() {
      const scene=input.air(),image=input.plume?.(),key=JSON.stringify([scene,image?.signature]);
      if(layer && map.getLayer(layer.id) && airKey===key)return;
      if (layer && map.getLayer(layer.id)) map.removeLayer(layer.id);
      layer=null;airKey=key;
      const points=emissions(scene.sources,scene.wind,map.getContainer().clientWidth<PHONE_PX?PARTICLES_PHONE:PARTICLES_WIDE);
      if (!points.length) return;
      const origin=maplibregl.MercatorCoordinate.fromLngLat(input.center());
      const metres=origin.meterInMercatorCoordinateUnits(),buffer=[];
      for(const p of points) {
        const ll=maplibregl.MercatorCoordinate.fromLngLat([p.lon,p.lat]);
        const toward=p.kind==='reach'||(!input.dashboard&&p.kind==='far');
        buffer.push(ll.x-origin.x,ll.y-origin.y,p.seed,p.reach,p.kind==='near'?0:1,toward?1:.55);
      }
      const windCount=scene.sources.some(s=>s.on&&s.kind&&s.kind!=='near')?(map.getContainer().clientWidth<PHONE_PX?WIND_PHONE:WIND_WIDE):0;
      const random=windRandom();
      for(let i=0;i<windCount;i++) {
        const seed=random(),x=(random()-.5)*WIND_BOX_M*metres,y=(random()-.5)*WIND_BOX_M*metres;
        // Two triangles per streak: style.x encodes its side; style.y its head/tail.
        for(const [side,tail] of [[2,0],[3,0],[3,1],[2,0],[3,1],[2,1]])buffer.push(x,y,seed,WIND_TRAVEL_M,side,tail);
      }
      layer={id:'setup-exhaust-particles',type:'custom',renderingMode:'3d',time:0,opacity:0,
        reveal:0,windCount,settled:0,
        onAdd(_,gl) {
          const webgl2=typeof WebGL2RenderingContext!=='undefined' && gl instanceof WebGL2RenderingContext;
          const head=webgl2?'#version 300 es\n':'',attribute=webgl2?'in':'attribute',varyOut=webgl2?'out':'varying',varyIn=webgl2?'in':'varying';
          const vertex=`${head}precision highp float;
            ${attribute} vec4 a_point; ${attribute} vec2 a_style;
            uniform mat4 u_matrix; uniform vec2 u_origin; uniform vec2 u_wind;uniform vec2 u_viewport;
            uniform float u_time; uniform float u_metre; uniform float u_opacity; uniform float u_dpr;uniform float u_reveal;uniform float u_wind_width;uniform float u_settled;uniform vec4 u_bounds;
            ${varyOut} float v_alpha;${varyOut} float v_wind;${varyOut} float v_edge;${varyOut} float v_haze;${varyOut} vec2 v_uv;
            void main(){float age=fract(u_time*${VISUAL_SPEED_MPS.toFixed(1)}/a_point.w+a_point.z);
              float wind=step(1.5,a_style.x);float reach=wind>.5?age*a_point.w-${WIND_LENGTH_M.toFixed(1)}*a_style.y:age*a_point.w*a_style.x;
              float lift=${START_HEIGHT_M.toFixed(1)}+sin(age*3.14159265)*${LIFT_M.toFixed(1)}*(.4+a_point.z*.6);
              float scatter=sin(a_point.z*173.3)*mix(${NEAR_SPREAD_M.toFixed(1)},${PARTICLE_SPREAD_M.toFixed(1)},a_style.x)*(1.0-wind);
              vec2 drift=(u_wind*reach+vec2(-u_wind.y,u_wind.x)*scatter)*u_metre;
              vec4 p=vec4(u_origin+a_point.xy+drift,lift*u_metre,1.0);
              float haze=step(a_point.z,${HAZE_SHARE.toFixed(2)})*(1.0-wind);
              v_uv=(p.xy-u_bounds.xy)/u_bounds.zw;gl_Position=u_matrix*p;
              if(wind>.5){vec4 tip=u_matrix*vec4(p.xy+u_wind*${WIND_LENGTH_M.toFixed(1)}*u_metre,p.z,1.0);
                vec2 direction=(tip.xy/tip.w-gl_Position.xy/gl_Position.w)*u_viewport;
                vec2 normal=normalize(vec2(-direction.y,direction.x));
                gl_Position.xy+=normal*(a_style.x-2.5)*u_wind_width*2.0/u_viewport*gl_Position.w;}
              gl_PointSize=mix(${GRAIN_PX.toFixed(1)},${HAZE_PX.toFixed(1)},haze)*(1.0-age*.4)*u_dpr;
              float front=wind>.5?1.0:1.0-smoothstep(u_reveal-.04,u_reveal+.04,age*a_style.x);
              float retained=mix(1.0,step(${(1-SETTLED_KEEP_SHARE).toFixed(4)},fract(a_point.z*37.0)),u_settled);
              v_wind=wind;v_haze=haze;v_edge=(a_style.x-2.5)*2.0;v_alpha=sin(age*3.14159265)*u_opacity*front*(wind>.5?${WIND_ALPHA.toFixed(2)}*(1.0-u_settled)*(1.0-a_style.y*.8):retained*a_style.y*mix(${GRAIN_ALPHA.toFixed(2)},${HAZE_ALPHA.toFixed(2)},haze));}`;
          const fragment=`${head}precision mediump float;${varyIn} float v_alpha;${varyIn} float v_wind;${varyIn} float v_edge;${varyIn} float v_haze;${varyIn} vec2 v_uv;uniform vec3 u_colour;uniform vec3 u_wind_colour;uniform sampler2D u_zone;uniform float u_has_zone;
            ${webgl2?'out vec4 outColor;':''}
            void main(){float d=length(gl_PointCoord-.5)*2.0;float a=v_wind>.5?(1.0-smoothstep(.25,1.0,abs(v_edge)))*v_alpha:(1.0-smoothstep(.15,1.0,d))*v_alpha;
              float zone=${webgl2?'texture':'texture2D'}(u_zone,v_uv).a;
              float inside=step(0.0,v_uv.x)*step(v_uv.x,1.0)*step(0.0,v_uv.y)*step(v_uv.y,1.0);
              a*=mix(1.0,smoothstep(.02,.18,zone)*inside,u_has_zone*(1.0-v_wind));
              ${webgl2?'outColor':'gl_FragColor'}=vec4(mix(mix(u_colour,u_wind_colour,${SOOT_INK_SHARE.toFixed(2)}*(1.0-v_haze)),u_wind_colour,v_wind)*a,a);}`;
          this.gl=gl;this.program=shaderProgram(gl,vertex,fragment);
          this.buffer=gl.createBuffer();gl.bindBuffer(gl.ARRAY_BUFFER,this.buffer);gl.bufferData(gl.ARRAY_BUFFER,new Float32Array(buffer),gl.STATIC_DRAW);
          this.point=gl.getAttribLocation(this.program,'a_point');this.style=gl.getAttribLocation(this.program,'a_style');
          this.uniforms=Object.fromEntries(['matrix','origin','wind','viewport','time','metre','opacity','dpr','colour','wind_colour','reveal','wind_width','settled','bounds','zone','has_zone'].map(n=>[n,gl.getUniformLocation(this.program,'u_'+n)]));
          this.texture=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,this.texture);
          gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
          gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
          const flip=gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL);
          try{gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,false);
            if(image)gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,image.image);
            else gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,1,1,0,gl.RGBA,gl.UNSIGNED_BYTE,new Uint8Array([0,0,0,0]));
          }finally{gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,flip);}
        },
        render(gl,matrix) {
          if(!this.program || !this.opacity)return;
          gl.useProgram(this.program);gl.bindBuffer(gl.ARRAY_BUFFER,this.buffer);
          gl.enableVertexAttribArray(this.point);gl.vertexAttribPointer(this.point,4,gl.FLOAT,false,24,0);
          gl.enableVertexAttribArray(this.style);gl.vertexAttribPointer(this.style,2,gl.FLOAT,false,24,16);
          const u=this.uniforms,angle=((input.visualWind?.() ?? scene.wind)+180)*Math.PI/180;
          gl.uniformMatrix4fv(u.matrix,false,matrix);gl.uniform2f(u.origin,origin.x,origin.y);
          // Mercator y increases southwards; weather bearings increase clockwise from north.
          gl.uniform2f(u.wind,Math.sin(angle),-Math.cos(angle));gl.uniform1f(u.time,this.time);
          gl.uniform2f(u.viewport,gl.drawingBufferWidth,gl.drawingBufferHeight);
          gl.uniform1f(u.wind_width,(map.getContainer().clientWidth<PHONE_PX?WIND_WIDTH_PHONE_PX:WIND_WIDTH_WIDE_PX)*gl.drawingBufferWidth/map.getContainer().clientWidth);
          // Point size uses the actual canvas density too; a 2× cap makes soot too small on 3× phones.
          gl.uniform1f(u.metre,metres);gl.uniform1f(u.opacity,this.opacity);gl.uniform1f(u.dpr,gl.drawingBufferWidth/map.getContainer().clientWidth);
          gl.uniform1f(u.reveal,this.reveal);gl.uniform1f(u.settled,this.settled);
          if(image){const nw=maplibregl.MercatorCoordinate.fromLngLat(image.corners[0]),se=maplibregl.MercatorCoordinate.fromLngLat(image.corners[2]);
            gl.uniform4f(u.bounds,nw.x,nw.y,se.x-nw.x,se.y-nw.y);}
          else gl.uniform4f(u.bounds,0,0,1,1);
          gl.activeTexture(gl.TEXTURE0);gl.bindTexture(gl.TEXTURE_2D,this.texture);gl.uniform1i(u.zone,0);gl.uniform1f(u.has_zone,image?1:0);
          gl.uniform3fv(u.colour,input.color().map(value=>value/255));
          gl.uniform3fv(u.wind_colour,(input.windColor?.()||input.color()).map(value=>value/255));
          gl.enable(gl.BLEND);gl.blendFunc(gl.ONE,gl.ONE_MINUS_SRC_ALPHA);gl.depthMask(false);
          gl.drawArrays(gl.POINTS,0,points.length);
          if(windCount)gl.drawArrays(gl.TRIANGLES,points.length,windCount*6);
        },
        onRemove(_,gl){if(this.texture)gl.deleteTexture(this.texture);if(this.buffer)gl.deleteBuffer(this.buffer);if(this.program)gl.deleteProgram(this.program);this.program=null;this.buffer=null;this.texture=null;}
      };
      // Compose the low grains with the field before translucent walls cover them.
      try {map.addLayer(layer,map.getLayer('setup-buildings')?'setup-buildings':'bqe-case');}
      catch (_) {if(map.getLayer(layer.id))map.removeLayer(layer.id);else if(layer.gl)layer.onRemove(map,layer.gl);layer=null;}
    }
    function apply(phase,progress,seconds) {
      held={phase,progress,seconds};const pose=frame(phase,progress,flatPose().zoom,inspectPose().zoom);
      input.roadProgress?.(phase===0?0:phase===1?ease(progress):1);
      poseApply(pose);
      const spread=phase===2?clamp(progress/GROW_END):0;
      if(layer){layer.time=seconds;layer.opacity=pose.air;layer.reveal=spread;layer.settled=0;}
      if(field)field.reveal=spread;
      // At full spread the masked image matches the ordinary result's pixels.
      if(map.getLayer('plume'))map.setPaintProperty('plume','raster-opacity',field?0:phase===2?ease(progress/AIR_FADE):0);
      map.triggerRepaint();
    }
    function poseApply(pose){
      map.jumpTo({center:input.dashboard?map.getCenter():input.center(),zoom:pose.zoom,pitch:pose.pitch,bearing:pose.bearing});
      if(map.getLayer('setup-buildings') && Math.abs(pose.buildings-buildingScale)>.002) {
        buildingScale=pose.buildings;
        map.setLayoutProperty('setup-buildings','visibility',pose.buildings>0?'visible':'none');
        map.setPaintProperty('setup-buildings','fill-extrusion-height',['*',['coalesce',['get','render_height'],0],pose.buildings]);
        map.setPaintProperty('setup-buildings','fill-extrusion-base',['*',['coalesce',['get','render_min_height'],0],pose.buildings]);
      }
    }
    function pause(){version++;if(raf!=null)cancelAnimationFrame(raf);raf=null;active=false;map.stop();
      if(viewDone){viewDone(false);viewDone=null;}viewTarget=null;}
    function play(phase,elapsed,total,offset) {
      pause();listen();settled=false;paused=false;install();if(phase===2){buildField();buildParticles();}
      const token=version,started=performance.now();active=true;
      const tick=now=>{if(token!==version)return;const time=Math.min(total,elapsed+now-started);
        apply(phase,time/total,(offset+time)/FRAME_MS);
        if(time<total)raf=requestAnimationFrame(tick);else{raf=null;active=false;}};
      tick(started);
    }
    function removeField(){if(field&&map.getLayer(field.id))map.removeLayer(field.id);field=null;fieldKey='';}
    function finish(){const seconds=held?.seconds??ambientTime;pause();listen();held=null;preparing?.();settled=true;
      install();removeField();buildParticles();ambientTime=seconds;input.roadProgress?.(1);
      if(!input.dashboard)poseApply(flatPose());
      else if(map.getPitch())poseApply({zoom:map.getZoom(),pitch:map.getPitch(),bearing:map.getBearing(),buildings:1});
      if(layer){layer.time=ambientTime;layer.opacity=reduced.matches?0:SETTLED_ALPHA;layer.reveal=1;layer.settled=1;}
      if(map.getLayer('plume'))map.setPaintProperty('plume','raster-opacity',1);
      map.triggerRepaint();syncAmbient();}
    function syncAmbient(){
      if(!settled)return;
      if(raf!=null){cancelAnimationFrame(raf);raf=null;}
      if(!visible()||paused||!layer){if(layer)layer.opacity=reduced.matches?0:SETTLED_ALPHA;return;}
      let last=performance.now(),painted=last;const token=version;
      const tick=now=>{if(token!==version||!settled||paused||!visible()){raf=null;return;}
        ambientTime+=(now-last)/FRAME_MS*SETTLED_SPEED*(input.visualSpeed?.() ?? 1);last=now;
        if(now-painted>=AMBIENT_FRAME_MS){layer.time=ambientTime;layer.opacity=SETTLED_ALPHA;layer.reveal=1;layer.settled=1;map.triggerRepaint();painted=now;}
        raf=requestAnimationFrame(tick);};
      raf=requestAnimationFrame(tick);
    }
    function completeView(){
      const target=viewTarget,resolve=viewDone;viewDone=null;viewTarget=null;pause();
      poseApply(viewEnd);settled=true;
      if(layer){layer.time=ambientTime;layer.reveal=1;layer.settled=1;layer.opacity=reduced.matches?0:SETTLED_ALPHA;}
      map.triggerRepaint();resolve?.(!!target);
    }
    function visibilityChange(){
      if(!visible()&&active){if(viewTarget!==null)completeView();else{pause();input.reset?.();}}
      syncAmbient();
    }
    function motionChange(){
      if(reduced.matches){if(viewTarget!==null)completeView();else if(active){pause();input.reset?.();}
        if(layer)layer.opacity=0;map.triggerRepaint();}
      syncAmbient();
    }
    function suspend(){paused=true;if(viewTarget!==null)completeView();else pause();}
    function resume(){paused=false;syncAmbient();}
    function destroy(){pause();held=null;settled=false;preparing?.();destroyed=true;unlisten();
      if(layer&&map.getLayer(layer.id))map.removeLayer(layer.id);layer=null;airKey='';removeField();
      if(map.getLayer('setup-buildings'))map.removeLayer('setup-buildings');
      if(map.getSource('setup-building-shapes'))map.removeSource('setup-building-shapes');
      if(map.getLayer('plume'))map.setPaintProperty('plume','raster-opacity',1);
      input.roadProgress?.(1);map.triggerRepaint();}
    async function view(threeD,duration){
      if(!map.getLayer('bqe-case'))return false;
      pause();listen();held=null;settled=false;install();removeField();buildParticles();input.roadProgress?.(1);
      if(map.getLayer('plume'))map.setPaintProperty('plume','raster-opacity',1);
      if(threeD&&!input.dashboard&&!map.getSource('setup-building-shapes')){const pending=version;await prepare();if(destroyed||version!==pending+1)return false;}
      const from={zoom:map.getZoom(),pitch:map.getPitch(),bearing:map.getBearing(),buildings:Math.max(0,buildingScale)};
      if(input.dashboard && threeD)dashboardFlat={...from,pitch:0,buildings:0};
      const to=threeD?inspectPose():input.dashboard?(dashboardFlat||{...from,pitch:0,buildings:0}):flatPose();
      viewEnd=to;
      const total=reduced.matches?0:Math.max(0,duration||0),token=version,started=performance.now();active=true;
      return new Promise(resolve=>{viewDone=resolve;viewTarget=!!threeD;
        const tick=now=>{if(token!==version)return;const t=total?ease((now-started)/total):1;
          poseApply(Object.fromEntries(['zoom','pitch','bearing','buildings'].map(key=>[key,mix(from[key],to[key],t)])));
          if(layer){layer.time=ambientTime;layer.opacity=reduced.matches?0:SETTLED_ALPHA;layer.reveal=1;layer.settled=1;}
          map.triggerRepaint();
          if(t<1)raf=requestAnimationFrame(tick);else{raf=null;active=false;settled=true;viewDone=null;viewTarget=null;resolve(!!threeD);syncAmbient();}};
        tick(started);
      });
    }
    async function prepare(){
      pause();listen();settled=false;if(layer)layer.opacity=0;if(field)field.reveal=0;
      install();const building=map.getLayer('setup-buildings');if(!building)return false;
      const box=map.getContainer(),snapshot=document.createElement('canvas');
      snapshot.width=map.getCanvas().width;snapshot.height=map.getCanvas().height;
      snapshot.style.cssText='position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:3';
      return new Promise(resolve=>{
        let timer,done=false;
        const cleanup=result=>{if(done)return;done=true;clearTimeout(timer);map.off('render',prime);map.off('idle',loaded);
          snapshot.remove();preparing=null;map.jumpTo({center:input.center(),zoom:flatPose().zoom,pitch:0,bearing:0});resolve(result);};
        const loaded=()=>{
          const unique=new Map(),center=input.center();
          for(const f of map.querySourceFeatures(building.source,{sourceLayer:'building'})){
            if(!(f.properties?.render_height>0)||f.properties.hide_3d===true||!['Polygon','MultiPolygon'].includes(f.geometry.type))continue;
            const key=JSON.stringify([f.geometry,f.properties.render_height]);
            if(!unique.has(key))unique.set(key,{type:'Feature',geometry:f.geometry,properties:f.properties});
          }
          // Retain the actual loaded footprints: zooming back out must not replace
          // them with a coarser tile that omits buildings during the height animation.
          const distance=f=>{const q=f.geometry.type==='Polygon'?f.geometry.coordinates[0][0]:f.geometry.coordinates[0][0][0];return (q[0]-center[0])**2+(q[1]-center[1])**2;};
          const features=[...unique.values()].sort((a,b)=>distance(a)-distance(b)).slice(0,BUILDINGS_MAX);
          if(features.length){
            const spec=map.getStyle().layers.find(row=>row.id==='setup-buildings');
            map.removeLayer('setup-buildings');delete spec['source-layer'];spec.source='setup-building-shapes';
            if(map.getSource(spec.source))map.removeSource(spec.source);
            map.addSource(spec.source,{type:'geojson',data:{type:'FeatureCollection',features}});
            map.addLayer(spec,'bqe-case');
          }
          cleanup(!!features.length);
        };
        const prime=()=>{if(done)return;
          // Copy inside render, before WebGL clears its non-preserved drawing buffer.
          try{snapshot.getContext('2d').drawImage(map.getCanvas(),0,0);box.append(snapshot);}catch(_){}
          map.once('idle',loaded);map.jumpTo({center:input.center(),zoom:CAM[1].zoom,pitch:CAM[1].pitch,bearing:CAM[1].bearing});};
        preparing=()=>cleanup(false);timer=setTimeout(()=>cleanup(false),PREPARE_MS);
        map.once('render',prime);map.triggerRepaint();
      });
    }
    return {play,pause,finish,prepare,view,suspend,resume,destroy,
      refresh(){if(held?.phase===2){buildField();buildParticles();apply(held.phase,held.progress,held.seconds);}
        else if(settled || (input.dashboard && active)){buildParticles();if(layer){layer.time=ambientTime;layer.opacity=reduced.matches?0:SETTLED_ALPHA;layer.reveal=1;layer.settled=1;}syncAmbient();}},
      style(){const reset=active||held||preparing||settled;if(input.dashboard && viewTarget!==null)completeView();destroy();if(reset)input.reset?.();}};
  }
  const api={frame,inspectionZoom,emissions,particle,illustrativeScenario,create};
  if(typeof module!=='undefined' && module.exports)module.exports=api;
  else window.HomeAirMapReveal=api;
})();

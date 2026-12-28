// Entry for the vendored, tree-shaken three.js bundle (public/vendor/three.min.js).
// Add an export here if the 3D view starts using another three.js class, then run `npm run build:vendor`.
export {
  Scene, PerspectiveCamera, WebGLRenderer, Color, Fog, HemisphereLight, DirectionalLight, AmbientLight,
  BoxGeometry, PlaneGeometry, EdgesGeometry, MeshStandardMaterial, MeshLambertMaterial, MeshBasicMaterial,
  LineBasicMaterial, Mesh, InstancedMesh, LineSegments, Object3D, Group, Raycaster, Vector2, Vector3, Matrix4,
  GridHelper, BufferGeometry, Float32BufferAttribute, CanvasTexture, Sprite, SpriteMaterial, SRGBColorSpace, DoubleSide, MathUtils,
} from 'three';
export { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

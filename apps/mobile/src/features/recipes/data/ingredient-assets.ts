import type { ImageSourcePropType } from 'react-native';
import avocadoImg from '../../../../assets/demo/ingredients/avocado.jpg';
import bellPepperImg from '../../../../assets/demo/ingredients/bell-pepper.jpg';
import butterImg from '../../../../assets/demo/ingredients/butter.jpg';
import chickenImg from '../../../../assets/demo/ingredients/chicken.jpg';
import chickpeasImg from '../../../../assets/demo/ingredients/chickpeas.jpg';
import coffeeImg from '../../../../assets/demo/ingredients/coffee.jpg';
import cucumberImg from '../../../../assets/demo/ingredients/cucumber.jpg';
import eggplantImg from '../../../../assets/demo/ingredients/eggplant.jpg';
import eggImg from '../../../../assets/demo/ingredients/egg.jpg';
import fetaImg from '../../../../assets/demo/ingredients/feta.jpg';
import flourImg from '../../../../assets/demo/ingredients/flour.jpg';
import garlicImg from '../../../../assets/demo/ingredients/garlic.jpg';
import lemonImg from '../../../../assets/demo/ingredients/lemon.jpg';
import oliveOilImg from '../../../../assets/demo/ingredients/olive-oil.jpg';
import onionImg from '../../../../assets/demo/ingredients/onion.jpg';
import potatoImg from '../../../../assets/demo/ingredients/potato.jpg';
import riceImg from '../../../../assets/demo/ingredients/rice.jpg';
import sugarImg from '../../../../assets/demo/ingredients/sugar.jpg';
import tomatoImg from '../../../../assets/demo/ingredients/tomato.jpg';
import zucchiniImg from '../../../../assets/demo/ingredients/zucchini.jpg';
import type { IngredientId } from './ingredients';

/**
 * Bundled ingredient photo registry — static imports so Metro can
 * resolve every asset at bundle time (no dynamic require, no runtime
 * URLs). Entries without a photo simply aren't listed; rows render the
 * generic fallback instead. Provenance: CREDITS.json in the assets dir.
 */
export const INGREDIENT_IMAGES: Partial<Record<IngredientId, ImageSourcePropType>> = {
  avocado: avocadoImg,
  'bell-pepper': bellPepperImg,
  butter: butterImg,
  chicken: chickenImg,
  chickpeas: chickpeasImg,
  coffee: coffeeImg,
  cucumber: cucumberImg,
  eggplant: eggplantImg,
  egg: eggImg,
  feta: fetaImg,
  flour: flourImg,
  garlic: garlicImg,
  lemon: lemonImg,
  'olive-oil': oliveOilImg,
  onion: onionImg,
  potato: potatoImg,
  rice: riceImg,
  sugar: sugarImg,
  tomato: tomatoImg,
  zucchini: zucchiniImg,
};
